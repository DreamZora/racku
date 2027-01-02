/**
 * The rack runtime: assembly, power sequencing, swaps, crash resets, and the rack handle.
 *
 * The main thread only builds firmware, runs Workers, sets up the links between them, and routes
 * calls from outside the rack; it never imports device code.
 *
 * @decision .agents/decisions/261112_035942-rack-architecture.md#gravity-rule
 * @decision .agents/decisions/261112_035943-hot-swap.md#the-swap-sequence
 * @decision .agents/decisions/261112_035943-hot-swap.md#the-main-thread-never-loads-device-code
 * @decision .agents/decisions/261116_024226-backplane-links.md#wiring-and-routing
 * @decision .agents/decisions/261116_024226-backplane-links.md#faults-and-resets
 * @decision .agents/decisions/261116_035534-call-metrics.md#reading
 * @decision .agents/decisions/261112_043034-device-api.md#rack-runtime
 * @decision .agents/decisions/261115_222025-p0-api-details.md#rack-handle
 * @decision .agents/decisions/261115_222025-p0-api-details.md#error-codes
 * @decision .agents/decisions/261115_222025-p0-api-details.md#resets
 * @decision .agents/decisions/261116_233919-automatic-assembly.md#scanned-manifests
 * @decision .agents/decisions/261116_233919-automatic-assembly.md#plan-file
 * @decision .agents/decisions/261116_233956-cold-swaps-and-restarts.md#three-ways-to-replace-an-instance
 * @decision .agents/decisions/261117_005743-fallback-rollback-and-history.md#update-history
 * @decision .agents/decisions/261117_062959-watchdog.md#biting
 * @decision .agents/decisions/261117_063228-bounded-backlogs.md#bounded-calls
 * @decision .agents/decisions/261117_185131-ending-instances.md#ending-an-instance
 * @decision .agents/decisions/261117_185131-ending-instances.md#stuck-threads
 * @decision .agents/decisions/261117_185131-ending-instances.md#failed-hot-swaps
 * @decision .agents/decisions/261227_210334-hot-swaps-of-hung-devices.md#what-the-swap-does-then
 * @decision .agents/decisions/261117_185225-outside-call-metrics.md#decision
 * @decision .agents/decisions/261120_011627-single-executables.md
 * @decision .agents/decisions/261124_055114-rack-dashboard.md#the-rack-keeps-its-recent-events
 * @decision .agents/decisions/261210_222701-error-data-in-reports.md#where-the-reported-form-applies
 * @decision .agents/decisions/261210_222701-error-data-in-reports.md#fresh-objects
 * @decision .agents/decisions/261212_044259-log-entry-bounds.md#where-messages-are-cut
 * @decision .agents/decisions/261210_082430-chassis-form.md#declaring-the-form
 * @decision .agents/decisions/261210_082430-chassis-form.md#observation
 * @decision .agents/decisions/261211_025602-chassis-details.md#forms-in-a-scanned-rack
 * @decision .agents/decisions/261211_025602-chassis-details.md#what-a-chassis-path-covers
 * @decision .agents/decisions/261211_025602-chassis-details.md#a-chassis-path-that-covers-nothing
 * @decision .agents/decisions/261211_025602-chassis-details.md#stuck-instances
 * @decision .agents/decisions/261223_010700-where-devices-sit.md#when-the-devices-move
 * @decision .agents/decisions/261223_010700-where-devices-sit.md#during-a-change
 * @decision .agents/decisions/261223_010700-where-devices-sit.md#wires
 * @decision .agents/decisions/261223_052414-configurations-that-ran.md#which-configuration-a-new-instance-gets
 * @decision .agents/decisions/261227_205737-start-options-in-the-manifest.md#which-value-holds
 */
import { AsyncLocalStorage } from "node:async_hooks";
import type { Dirent } from "node:fs";
import { readdir, realpath, rename, stat, unlink } from "node:fs/promises";
import { basename, join, relative, resolve as resolvePath, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { Backplane, type Slot as BaseSlot, type EveryWiring } from "./backplane.ts";
import { processId } from "./chassis/entries.ts";
import { failedText } from "./chassis/windows.ts";
import { type ConnectorInfo, isConnectorId } from "./connector.ts";
import { alive, type Control, openControl } from "./control.ts";
import type { CallOptions } from "./device.ts";
import {
  bigints,
  cutMessage,
  cutText,
  detailText,
  fromWireError,
  RackError,
  reportedError,
  reportedText,
  toWireError,
} from "./errors.ts";
import {
  buildFirmware as buildBundle,
  explainMissingPackage,
  type Firmware,
  type PackagedBuild,
  sweepFirmware,
  within,
} from "./firmware.ts";
import { CodeForms, type FilePaths } from "./forms.ts";
import { PortGuards } from "./guard.ts";
import { type Form, Instance, type InstanceHost, timedOut, type Wire } from "./instance.ts";
import { consoleLogger, type LogEntry, type Logger } from "./log.ts";
import {
  checkDeviceName,
  checkForm,
  isRackManifest,
  isSlotSpec,
  slot as mountSpec,
  parseAddress,
  type RackManifest,
  rack as rackManifest,
  type ScanSpec,
  type SlotSpec,
} from "./manifest.ts";
import type { DeviceMetrics, RackMetrics } from "./metrics.ts";
import {
  listOptions,
  OPTION_NAMES,
  optionsOfManifest,
  optionsOfStart,
  optionsReplaced,
  optionsThatHold,
  type RackOptions,
} from "./options.ts";
import {
  fileKey,
  hasOutsideFile,
  keyOfSource,
  type Packaged,
  packaged,
  sourceOfKey,
} from "./packaged.ts";
import {
  fitPlan,
  formatInstance,
  formatPlan,
  layoutOfRunning,
  makePlan,
  type Plan,
  type PlannedInstance,
  type PlanType,
  parsePlan,
  placeHotplug,
  type RunningInstance,
} from "./plan.ts";
import { guardable, listenerPlatform, neighborOf, portOf, refusalOf, sharesPort } from "./ports.ts";
import type {
  DataFromWorker,
  Fru,
  InheritedListener,
  InjectedFault,
  ListenOrder,
  LogNotice,
  Marker,
  MemberInfo,
  NeedInfo,
  Reservation,
  ReserveAsk,
} from "./protocol.ts";
import type {
  EventRecord,
  ListenerStatus,
  RackEvent,
  ReloadMode,
  ReloadResult,
  ReportedError,
  SlotState,
  SlotStatus,
  StuckThread,
  SwapAction,
  UpdateCause,
  UpdateRecord,
} from "./reports.ts";
import { cancelStreams } from "./streams.ts";
import { armTimer, type LongTimer } from "./timers.ts";
import { detach, transferList } from "./transfer.ts";

export type {
  EventRecord,
  ListenerStatus,
  RackEvent,
  ReloadMode,
  ReloadResult,
  SlotState,
  SlotStatus,
  StuckThread,
  SwapAction,
  UpdateCause,
  UpdateRecord,
} from "./reports.ts";

/** Options of {@link RackHandle.rollback}. */
export interface RollbackOptions {
  /** Firmware hash to go back to; by default, the firmware before the current one. */
  to?: string;
}

/** Options of {@link RackHandle.restart}. */
export interface RestartOptions {
  /** Reload the device's direct consumers after it restarts; default `true`. */
  cascade?: boolean;
}

/**
 * Options of {@link start}: those of one run of the rack, and those that tune it, of which each one
 * that is given wins over the manifest's.
 */
export interface StartOptions extends RackOptions {
  /** Base directory: relative slot paths resolve against it; defaults to the working directory. */
  baseDir?: string;
  /**
   * Receives every log entry but those that a device's instance drops past `logLimit`, each with a
   * message of at most 16,384 characters; defaults to one console line per entry.
   */
  logger?: Logger;
  /**
   * How a scanned rack uses its plan file, `<rack name>.plan` in the base directory:
   * - `true`, the default: follow the file while it fits the dependency graph, write it when it
   *   is missing, and refuse to start when it no longer fits.
   * - `"update"`: rewrite the file whenever the graph and the priorities give another plan, as
   *   `rack dev` does.
   * - `false`: neither read nor write it; the graph and the priorities alone give the plan.
   *
   * A rack whose manifest places devices by hand has no plan file and ignores this option.
   */
  plan?: boolean | "update";
  /**
   * Opens the management endpoint that `rack ctl` uses, once the rack runs: `true` for the
   * platform's default, a Unix socket on Linux and macOS and loopback TCP on Windows, or
   * `{ port }` for loopback TCP with a bearer token, `token` or `RACK_CONTROL_TOKEN` or a random
   * one. Its `stop` operation stops the rack. `rack start` and `rack dev` open one of their own.
   */
  control?: boolean | { port?: number; token?: string };
  /**
   * Lets `injectFault()` make a device crash or hang on purpose, for tests; default false, so
   * that a rack in production refuses it. The bench allows it always.
   */
  faultInjection?: boolean;
}

/** A running rack. */
export interface RackHandle {
  /** One entry per device, ordered by slot from the bottom up; empty after `stop()`. */
  status(): SlotStatus[];
  /**
   * Calls an RPC member of a port from outside the rack.
   *
   * @param address `<device>.<port>`.
   * @throws RackError `RACK_NO_ROUTE` for an unknown address or member, `RACK_LINK_DOWN` when
   *   the device is offline or the rack is stopped, or the error the call produced.
   */
  call(address: string, method: string, input: unknown, options?: CallOptions): Promise<unknown>;
  /**
   * Rebuilds every firmware and replaces the devices whose hash changed: with a hot swap, with a
   * cold swap for devices that declare `swap: "cold"`, or as a group with the consumers of a
   * contract that changed, which can start again with the firmware that they have. The results come
   * in the order in which the steps ended; a failed device carries `error`.
   *
   * A scanned rack also works its plan out again and moves to it: devices are plugged, moved,
   * rewired, and unplugged as the plan says. With `manifest`, the rack takes over an edited
   * manifest the same way, as `rack dev` does when the manifest file changes.
   *
   * A reload refused before its first step changes nothing, and the rack keeps the manifest that
   * it runs, so a later reload has to bring the refused one again.
   *
   * @throws RackError `RACK_SWAP_REJECTED` when the plan file of a rack run by `rack start` no
   *   longer fits, or when the manifest changes the rack's name or kind, or the value that holds for
   *   one of its options, or names a device file that doesn't build.
   */
  reload(manifest?: RackManifest): Promise<ReloadResult[]>;
  /**
   * Stops a device completely and starts it again from scratch, rebuilt from its file and
   * without its state; then its direct consumers reload to adapt to it, keeping their state.
   *
   * @param name The device.
   * @param options `cascade: false` leaves the consumers running.
   * @returns One result per device replaced, in order.
   * @throws RackError `RACK_INVALID_INPUT`, before anything happens, for options that aren't an
   *   object or a `cascade` that isn't a boolean; `RACK_NO_ROUTE` for an unknown device; or
   *   `RACK_SWAP_REJECTED` when the device cannot be rebuilt, does not fit, or fails to start;
   *   its slot then resets.
   */
  restart(name: string, options?: RestartOptions): Promise<ReloadResult[]>;
  /**
   * Replaces a device's firmware with an earlier one that the history still keeps, choosing
   * the kind of replacement as `reload()` does. Undoing a group replacement replaces the group.
   *
   * @param name The device.
   * @param options `to` names the firmware hash; by default, the firmware before the current one.
   * @returns One result per device replaced.
   * @throws RackError `RACK_INVALID_INPUT`, before anything happens, for options that aren't an
   *   object or a `to` that isn't a string of at most 128 characters; `RACK_NO_ROUTE` for an
   *   unknown device; or `RACK_SWAP_REJECTED` when there is no such firmware, it no longer fits
   *   the running plan, or the replacement fails.
   */
  rollback(name: string, options?: RollbackOptions): Promise<ReloadResult[]>;
  /**
   * Reads the update history, newest first: every swap, cold swap, restart, group replacement,
   * plug, unplug, rollback, and fallback, whether it succeeded or failed. The rack keeps at most
   * `historyLimit` records, in memory.
   *
   * @param name Only the records of this device.
   */
  history(name?: string): UpdateRecord[];
  /**
   * Reads the rack's feed of recent events: the events that `subscribe()` delivers, apart from
   * log entries of level `debug`, as records numbered from 1 when the rack starts. It answers at
   * once, and after `stop()` too. The rack keeps the last 1 000 records, in memory; a record
   * longer than 4 096 characters as JSON loses its details, has its messages cut, and carries
   * `cut: true`.
   *
   * @param after Only the records whose `seq` is greater: a whole number, 0 or more. A first
   *   record whose `seq` is greater than `after + 1` means that the records between them dropped
   *   out before they were read.
   * @returns The records, oldest first; without `after`, every record the rack keeps.
   * @throws RackError `RACK_INVALID_INPUT` for an `after` that isn't a whole number of 0 or more.
   */
  events(after?: number): EventRecord[];
  /**
   * Replaces a device, optionally with another device file; rolls back on failure.
   *
   * @throws RackError `RACK_NO_ROUTE`, `RACK_SWAP_REJECTED`, `RACK_MANIFEST`,
   *   `RACK_INVALID_CONFIG`, or `RACK_HOOK_FAILED`.
   */
  swap(name: string, source?: string | URL): Promise<void>;
  /**
   * Plugs a device into slot `u`.
   *
   * @throws RackError `RACK_MANIFEST` for layout and wiring problems, `RACK_SWAP_REJECTED`,
   *   `RACK_INVALID_CONFIG`, or `RACK_HOOK_FAILED`.
   */
  plug(u: number, spec: SlotSpec): Promise<void>;
  /**
   * Unplugs a device that nothing uses.
   *
   * @throws RackError `RACK_NO_ROUTE` or `RACK_SWAP_REJECTED`.
   */
  unplug(name: string): Promise<void>;
  /** Adds a listener; returns a function that removes it. */
  subscribe(listener: (event: RackEvent) => void): () => void;
  /**
   * Reads the call and event counters of every installed instance over the management bus.
   * Counters start at zero when an instance boots, so they restart when a device swaps or
   * resets.
   *
   * @returns One entry per device whose installed instance answered within `hookTimeout`,
   *   ordered by slot from the bottom up; no entries after `stop()`.
   */
  metrics(): Promise<RackMetrics>;
  /**
   * Makes a device crash or hang on purpose, for a test of its recovery, through the paths of a
   * real fault: `"crash"` throws an uncaught exception in its Worker, and `"hang"` blocks its
   * event loop until the event-loop watchdog bites. It resolves once the Worker has taken the
   * fault, before the crash or the bite, and waits for the management operations before it.
   *
   * A crash ends the device also when its own code takes uncaught exceptions: right before it,
   * racku removes the Worker's listeners of `uncaughtException` and clears its capture callback,
   * and where code of the device still takes it, racku logs a warning and ends the Worker with
   * exit code 1.
   *
   * @decision .agents/decisions/261216_221231-injected-crashes-and-own-listeners.md#what-an-injected-crash-does
   * @throws RackError `RACK_NO_ROUTE` for an unknown device; `RACK_SWAP_REJECTED` in a rack
   *   started without `faultInjection`, or for a hang while watchdogs are off; `RACK_INVALID_INPUT`
   *   for another kind; and `RACK_LINK_DOWN` when the device has no installed instance.
   */
  injectFault(name: string, kind: InjectedFault): Promise<void>;
  /** Powers devices off from the top down, so that panels stop listening first. */
  stop(): Promise<void>;
}

const CRASH_WINDOW = 60_000;
const CRASH_LIMIT = 3;
/**
 * How long the new instance of a hot swap that failed has to stop its listeners and answer the
 * requests that it holds, in ms; one that answers at all does so within a turn of its event loop.
 *
 * @decision .agents/decisions/261226_221627-listener-handover.md#the-way-back
 */
const LAST_ANSWERS_MS = 1_000;

/**
 * The window of the crash limit: 60 s, or four times the longest watchdog timeout if that is
 * longer, so that a device that hangs again after every reset still reaches the limit.
 *
 * @decision .agents/decisions/261117_062959-watchdog.md#biting
 * @param longestWatchdog The longest watchdog timeout of the device, in ms; 0 for none.
 * @returns The window in ms.
 */
export function crashWindow(longestWatchdog: number): number {
  return Math.max(CRASH_WINDOW, 4 * longestWatchdog);
}

/** The key of the handle's reload of hot-plug devices alone; not part of the public API. */
const RELOAD_HOTPLUG: unique symbol = Symbol("racku.reloadHotplug");
/** The key of the handle's sweep of firmware that nothing needs; not part of the public API. */
const SWEEP_FIRMWARE: unique symbol = Symbol("racku.sweepFirmware");
/** The key of the handle's log of the rack's own entries; not part of the public API. */
const LOG: unique symbol = Symbol("racku.log");

/** Logs an entry of the rack's own, as {@link rackLog} returns it. */
export type RackLog = (level: LogEntry["level"], message: string, data?: unknown) => void;

/**
 * The log of a rack's own entries, which reach its logger, its feed of recent events, and its
 * listeners, as the management endpoint that `rack start` opens logs what it does on its own.
 *
 * @param running A handle that `start()` returned.
 * @returns The rack's log of its own entries.
 * @throws RackError `RACK_NO_ROUTE` for an object that isn't a rack handle.
 * @decision .agents/decisions/261210_222701-error-data-in-reports.md#the-management-endpoint
 */
export function rackLog(running: RackHandle): RackLog {
  const log = (running as { [LOG]?: RackLog })[LOG];
  if (log === undefined) throw new RackError("RACK_NO_ROUTE", "not a rack handle");
  return log;
}

/**
 * Deletes the firmware of earlier runs that a rack doesn't need, once it holds its base
 * directory's management endpoint, as `rack start` does after it opens one.
 *
 * @decision .agents/decisions/261122_011655-security-review-fixes.md#code-loading-and-the-files-the-rack-writes
 */
export function sweepUnneededFirmware(running: RackHandle): Promise<void> {
  const sweep = (running as { [SWEEP_FIRMWARE]?: () => Promise<void> })[SWEEP_FIRMWARE];
  if (sweep === undefined) throw new RackError("RACK_NO_ROUTE", "not a rack handle");
  return sweep();
}

/** The files of a firmware on disk: none for firmware packaged inside an executable. */
function filesOf(firmware: Firmware): readonly string[] {
  return firmware.files ?? (firmware.packaged ? [] : [firmware.path]);
}

/**
 * Writes a file whole: to a new file, renamed into place, so that a crash leaves either the old
 * file or the new one, never one written halfway.
 *
 * @decision .agents/decisions/261122_011655-security-review-fixes.md#code-loading-and-the-files-the-rack-writes
 */
async function writeWhole(path: string, text: string): Promise<void> {
  const draft = `${path}.${process.pid}.tmp`;
  await Bun.write(draft, text);
  await rename(draft, path);
}

/**
 * Reloads the hot-plug devices of a rack alone: the watch of `rack start` applies their changes,
 * and leaves the fixed instances to `rack ctl reload`.
 *
 * @decision .agents/decisions/261121_065823-hot-plug-directories.md#when-changes-apply
 */
export function reloadHotplug(running: RackHandle): Promise<ReloadResult[]> {
  const reload = (running as { [RELOAD_HOTPLUG]?: () => Promise<ReloadResult[]> })[RELOAD_HOTPLUG];
  if (reload === undefined) throw new RackError("RACK_NO_ROUTE", "not a rack handle");
  return reload();
}

/**
 * Starts a rack: builds the firmware, boots and checks every device, and powers them on from the
 * bottom up; each device's listeners listen once it is active.
 *
 * @param manifest A manifest created by `rack()`.
 * @param options Base directory, logger, and the options that tune the rack, each of which wins over
 *   the manifest's.
 * @returns The rack handle.
 * @throws RackError `RACK_MANIFEST`, `RACK_INVALID_CONFIG`, or `RACK_HOOK_FAILED`; devices
 *   that were already powered on are powered off again first.
 */
export async function start(
  manifest: RackManifest,
  options: StartOptions = {},
): Promise<RackHandle> {
  if (!isRackManifest(manifest)) {
    throw new RackError("RACK_MANIFEST", "start() requires a manifest created by rack()");
  }
  const rack = new Rack(manifest, options);
  await rack.start();
  return rack.handle();
}

type Phase = "starting" | "running" | "stopping" | "stopped";

/**
 * One occupied slot of the rack, as the backplane knows it.
 *
 * @decision .agents/decisions/261211_025602-chassis-details.md#a-change-of-form
 * @decision .agents/decisions/261222_235822-new-instances-in-the-declared-form.md#which-form-a-new-instance-starts-in
 */
interface Slot extends BaseSlot {
  /**
   * The form of the instance that it runs or ran last, in which the rack brings back what ran: at
   * a reset, a cold replacement that failed, and a restart's cascade.
   */
  form: Form;
  /** What the manifest, or the spec that plugged it, last gave the device. */
  declared: Declared;
  /**
   * The last crash, or failed start, for which a probation takes the device back, as the JSON text
   * of its reported form.
   */
  crash?: string | undefined;
  /**
   * The change of the layout that runs now leaves the device out. It serves the devices wired to
   * it, and resets, until it is unplugged; while a device still uses it, or its thread is stuck,
   * it stays.
   */
  leaving: boolean;
  /**
   * For a copy that the plan made for an `own` need, the instance whose need that is. It stays,
   * while the instance runs firmware without the need, as after a fallback.
   */
  owner: string | undefined;
  /** The reset or the fallback that runs or ran last, for whose end the device's unplug waits. */
  reset: Promise<boolean> | undefined;
  /**
   * The instance that a hot swap has replaced, until it has ended, and whether the device has had its
   * one start beside it.
   *
   * @decision .agents/decisions/261227_041229-crash-after-hot-swap.md
   */
  retiring: { readonly old: Instance; readonly ended: Promise<void>; beside: boolean } | undefined;
  /**
   * Since its last update, the rack took it back with others, or failed to, so that a crash of its
   * own resets it. It still goes back with another one that crashes.
   */
  fellBack: boolean;
  /** When it last went down, or came back from that, by `performance.now()`; see {@link fill}. */
  turned: number;
  /**
   * When a hot swap last replaced a provider of its that a reload had still to give a port, and that
   * counted as down for it until then, by `performance.now()`; see {@link Rack.#portless}.
   */
  ported: number;
  /**
   * Its next start waits for the devices that it uses and that are down, since its last instance
   * failed to start, or crashed after a start without one; see {@link Rack.#untilServed}.
   */
  startsServed: boolean;
  /** The providers for which its reset waits; {@link Rack.#endWaits} empties it. */
  waits: readonly string[];
  /** When it last crashed or failed to start, or else came into the rack, by `performance.now()`. */
  failed: number;
  /** When the instance that did so last began its `powerOn`; see {@link Instance.began}. */
  tried: number;
  /** The needs without a provider that the log has named, until they get one. */
  readonly lacks: Set<string>;
  /**
   * Where the device sat before the change of the layout that runs now. One that the change leaves
   * out has it until the change unplugs the first, and every needs reach the device for as long.
   */
  was: number | undefined;
  /** The height that the change of the layout that runs now gives the device. */
  next: number | undefined;
}

/**
 * What the manifest, or the spec that plugged it, gives a device, whatever its instance runs, as
 * after a change that failed, or after a fallback.
 */
interface Declared {
  form: Form;
  config: unknown;
  /** The device's file; `undefined` for a device that the manifest leaves out and that stays. */
  source: string | undefined;
}

interface Layout {
  name: string;
  u: number;
  height: number;
}

/** A device that is to be wired: where it sits, what it runs or is to start, and its wires so far. */
type Wirable = Pick<Slot, "name" | "u" | "fru" | "config" | "wiring">;

/** A device with its FRU and the wires of its needs. */
interface Wired {
  name: string;
  fru: Fru;
  wiring: ReadonlyMap<string, Wire>;
  /** For a new instance that is to replace a running one: the wires that served that one. */
  served?: ReadonlyMap<string, Wire>;
}

/** A need of a device with the port to which it is wired. */
interface Use extends Wire {
  need: string;
  info: NeedInfo;
}

class Rack implements InstanceHost {
  #manifest: RackManifest;
  /** What `start()` got of the options that a manifest can give, over which it wins. */
  readonly #given: Readonly<RackOptions>;
  /** The value that holds for each of them, from the rack's start to its end. */
  readonly #options: ReturnType<typeof optionsThatHold>;
  readonly #baseDir: string;
  /** When this rack began to start; firmware written before it may be an earlier run's. */
  readonly #begun = Date.now();
  readonly #logger: Logger;
  readonly #callTimeout: number;
  readonly #hookTimeout: number;
  readonly #drainTimeout: number;
  readonly #planMode: boolean | "update";
  /** Patches in effect: the manifest's, or the wiring of a scanned rack's plan. */
  #patch: ReadonlyArray<readonly [string, string]>;
  /** The plan a scanned rack runs. */
  #plan: Plan | undefined;
  /**
   * FRU data of firmware described for planning: by hash, and for needs that come from the
   * configuration by hash and configuration; see `describedKey`.
   */
  readonly #described = new Map<string, Fru>();
  /**
   * While a reload runs, the devices that it is still to replace, by name, with their new firmware,
   * or why that can't be read.
   *
   * @decision .agents/decisions/261223_033214-contracts-that-move-between-devices.md
   */
  #coming: Map<string, Coming | RackError> | undefined;
  readonly #probationMs: number;
  readonly #historyLimit: number;
  /** Timeout of the event-loop watchdogs, or 0 when watchdogs are off. */
  readonly #watchdog: number;
  readonly #faultInjection: boolean;
  /** The most unfinished calls of a need, or from outside the rack to a device. */
  readonly #queueLimit: number;
  readonly #logLimit: number;
  /** Update records, oldest first, at most `#historyLimit`, each error as its kept text. */
  readonly #history: KeptRecord[] = [];
  #seq = 0;
  /**
   * The feed of recent events, oldest first, at most {@link FEED_LIMIT} records. Each is kept as
   * its JSON text, so that the text bounds its memory, and a read only parses it.
   *
   * @decision .agents/decisions/261124_055114-rack-dashboard.md#the-rack-keeps-its-recent-events
   */
  readonly #feed: string[] = [];
  /** The `seq` of the feed's newest record; 0 before the first. */
  #feedSeq = 0;
  /** Each device's known-good firmware, by device name. */
  readonly #knownGood = new Map<string, KnownGood>();
  /** What the devices' slots can't hold, as the rack last warned of it. */
  #unsettled: readonly string[] = [];
  /** Devices on probation, by name. Those that fall back together share one probation. */
  readonly #probation = new Map<string, Probation>();
  /** Bundles this rack built, by path; only these are ever deleted. */
  readonly #built = new Map<string, Firmware>();
  /** Every firmware this rack knows of, by hash, for rollbacks. */
  readonly #firmwares = new Map<string, Firmware>();
  /** The forms that go with the devices' code. See {@link #formFor}. */
  readonly #forms = new CodeForms();
  readonly #slots = new Map<string, Slot>();
  readonly #backplane: Backplane;
  readonly #listeners = new Set<(event: RackEvent) => void>();
  /** Resolves at the next change of a device's state, for what waits for one. */
  #change = Promise.withResolvers<void>();
  /** Every instance whose Worker has not exited. */
  readonly #instances = new Set<Instance>();
  /** Instances being ended, until their thread stops or turns out stuck; see {@link #end}. */
  readonly #ending = new Map<Instance, Ending>();
  /** Threads of ended instances that didn't stop within `hookTimeout`, until they stop. */
  readonly #stuck = new Map<Instance, Stuck>();
  /**
   * The rack's table of listeners: the addresses each instance reserved, until its thread
   * stops, which a thread stuck in native code doesn't.
   *
   * @decision .agents/decisions/261118_070617-panels-as-devices.md#conflicts
   */
  readonly #addresses = new Map<Instance, Address[]>();
  /**
   * The ports each device's listeners got, which its later instances keep, until the device is
   * unplugged or the rack stops.
   *
   * @decision .agents/decisions/261118_070617-panels-as-devices.md#port-0
   */
  readonly #ports = new Map<string, Omit<InheritedListener, "held">[]>();
  /** The guards of the devices' ports, on Windows, which stay while a device has no instance. */
  readonly #guards = new PortGuards((device, port, failed) =>
    this.#log(
      "warn",
      `the rack can't guard port ${port}: ${failedText(failed)}; a hot swap leaves it free for a moment, and any program can take it while nothing of the rack listens`,
      { port },
      device,
    ),
  );
  #phase: Phase = "starting";
  readonly #controlOption: StartOptions["control"];
  #control: Control | undefined;
  #startFault: RackError | undefined;
  /**
   * The hot-plug devices that crashed or bit while the rack started, which leave out their group
   * instead of failing the start.
   *
   * @decision .agents/decisions/261121_065823-hot-plug-directories.md#failures
   */
  readonly #startCrashes = new Map<string, RackError>();
  /** The firmware of the instance whose crash made {@link #startFault}. */
  #startFaultFirmware: Firmware | undefined;
  #operations: Promise<unknown> = Promise.resolve();
  /**
   * What the executable that runs this rack packaged; `undefined` outside an executable.
   *
   * @decision .agents/decisions/261120_011627-single-executables.md#devices-from-outside-files
   */
  readonly #packaged: Packaged | undefined = packaged();
  /** The packaged firmware of each device file, by source, once asked for. */
  readonly #packagedFirmware = new Map<string, Firmware>();
  /**
   * In an executable, while the rack starts: the device files whose outside file failed, which
   * start from their packaged firmware.
   */
  readonly #fellBack = new Map<string, Fallen>();
  /**
   * While the rack starts: what the firmware of each outside file declared, with what
   * configuration, and in which form, in which its packaged firmware is read too.
   */
  readonly #outsideFrus = new Map<
    string,
    { fru: Fru; config: unknown; hash: string; form: Form }
  >();
  /** While an executable starts with outside files, by device: how it would run without them. */
  readonly #packagedRuns = new Map<string, PackagedRun>();
  /** The plan that a scanned rack would have then, where its packaged firmware gives one. */
  #packagedPlan: Plan | undefined;
  /** The device files whose packaged firmware didn't load at this start, with why. */
  readonly #unread = new Map<string, RackError>();
  /** Keys of the warnings that #warnOnce gave. */
  readonly #warned = new Set<string>();
  /** The warning that the rack runs as process 1 was given, at its first chassis child. */
  #warnedProcessOne = false;
  /**
   * The models that `devices` gave at the last scan whose layout the rack adopted, with those of
   * the instances that it left running when it adopted the layout in part, for reloads of hot-plug
   * devices alone, which place the hot-plug devices around the plan that runs.
   */
  #fixedModels: Map<string, ModelSource> | undefined;
  /** The instances of the last layout with hot-plug devices, fixed ones at their new slots. */
  #running: RunningInstance[] | undefined;
  /** The hot-plug files that the last scan left out, by absolute path. */
  #leftOut = new Map<string, LeftOutFile>();
  /** What the log last said about each hot-plug file left out, so that it says it once. */
  readonly #leftOutLogged = new Map<string, string>();
  /** The device files of each hot-plug directory at the last scan, or `undefined` when missing. */
  readonly #hotplugFiles = new Map<string, number | undefined>();
  /** Whether each chassis path of the manifest covered a device file at the last scan. */
  readonly #chassisCover = new Map<string, boolean>();
  /** Where each hot-plug directory led that led out of the base directory at the last scan. */
  readonly #ledOut = new Map<string, string>();

  constructor(manifest: RackManifest, options: StartOptions) {
    this.#manifest = manifest;
    this.#baseDir = resolvePath(options.baseDir ?? process.cwd());
    this.#logger = options.logger ?? consoleLogger;
    this.#given = optionsOfStart(options);
    this.#options = optionsThatHold(
      this.#given,
      optionsOfManifest(manifest.name, manifest.options),
    );
    this.#callTimeout = this.#options.callTimeout;
    this.#hookTimeout = this.#options.hookTimeout;
    this.#drainTimeout = this.#options.drainTimeout;
    this.#probationMs = this.#options.probation;
    this.#historyLimit = this.#options.historyLimit;
    this.#watchdog = this.#options.watchdog;
    this.#queueLimit = this.#options.queueLimit;
    this.#logLimit = this.#options.logLimit;
    this.#planMode = options.plan ?? true;
    if (this.#planMode !== true && this.#planMode !== false && this.#planMode !== "update") {
      throw new RackError("RACK_MANIFEST", 'start option plan must be true, false, or "update"');
    }
    this.#patch = manifest.patch;
    this.#controlOption = options.control;
    this.#faultInjection = options.faultInjection === true;
    this.#backplane = new Backplane(
      this.#slots,
      this.#instances,
      this.#callTimeout,
      this.#hookTimeout,
      this.#queueLimit,
      (instance) => this.#everyOf(instance),
    );
  }

  handle(): RackHandle {
    return Object.freeze({
      status: () => this.#status(),
      call: (address: string, method: string, input: unknown, options: CallOptions = {}) =>
        this.#phase === "running"
          ? this.#backplane.call(address, method, input, options, "rack")
          : refuse(`${address}.${method}`, input, options),
      reload: (manifest?: RackManifest) => this.#operate("reload", () => this.#reload(manifest)),
      [RELOAD_HOTPLUG]: () => this.#operate("reload", () => this.#reload(undefined, true)),
      [SWEEP_FIRMWARE]: () => this.#sweepFirmware(),
      [LOG]: (level: LogEntry["level"], message: string, data?: unknown) =>
        this.#log(level, message, data),
      swap: (name: string, source?: string | URL) =>
        this.#operate("swap", () => this.#swap(name, source)),
      restart: (name: string, options: RestartOptions = {}) => {
        const wrong = wrongOptions("restart", options);
        if (wrong !== undefined) return Promise.reject(wrong);
        return this.#operate("restart", () => this.#restart(name, options.cascade ?? true));
      },
      rollback: (name: string, options: RollbackOptions = {}) => {
        const wrong = wrongOptions("rollback", options);
        if (wrong !== undefined) return Promise.reject(wrong);
        return this.#operate("rollback", () => this.#rollback(name, options.to));
      },
      // Each read gets objects of its own, its errors parsed from the text that the rack keeps.
      // @decision .agents/decisions/261210_222701-error-data-in-reports.md#fresh-objects
      history: (name?: string) =>
        this.#history
          .filter((record) => name === undefined || record.device === name)
          .reverse()
          .map(readRecord),
      events: (after?: number) => this.#events(after),
      plug: (u: number, spec: SlotSpec) => this.#operate("plug", () => this.#plug(u, spec)),
      unplug: (name: string) => this.#operate("unplug", () => this.#unplug(name)),
      subscribe: (listener: (event: RackEvent) => void) => {
        this.#listeners.add(listener);
        return () => {
          this.#listeners.delete(listener);
        };
      },
      stop: () => this.#serialize(() => this.#stop()),
      metrics: () => this.#metrics(),
      injectFault: (name: string, kind: InjectedFault) =>
        this.#serialize(() => this.#injectFault(name, kind)),
    });
  }

  // ---- Instance host ----

  onData(instance: Instance, message: DataFromWorker): void {
    this.#backplane.onData(instance, message);
  }

  /**
   * Logs a device's entry, whose data its Worker host wrote in the device's thread as JSON text
   * within the bound, which `isControlNotice()` checked, or cut.
   *
   * @decision .agents/decisions/261211_073412-device-log-data.md#what-each-receiver-gets
   */
  onLog(instance: Instance, notice: LogNotice): void {
    this.#entry(notice.level, notice.message, instance.slot, notice.data, notice.cut === true);
  }

  /**
   * Reserves a listener's address for an instance in `powerOn`. Two listeners on one port
   * conflict, whatever their hostnames, also two of one instance, unless they belong to two
   * instances of one device, as in a hot swap. An address that the instance reserved already,
   * by its hostname, declared port, and order, is refused too: the Worker host asks once for each
   * `serve()` call, each with an order of its own, so only code that took the instance's control
   * port, by replacing built-ins of its Worker, can ask for one again. So is a host name at which
   * the system lets any user's program join, without anything that tells of it.
   *
   * A refusal holds the host name cut to 16,384 characters, in its message and in its
   * `data.listener`, since it goes back to the device's thread, which has the whole name; the
   * table of listeners keeps the whole name, by which it matches the instance's later asks.
   *
   * @decision .agents/decisions/261118_070617-panels-as-devices.md#conflicts
   * @decision .agents/decisions/261118_070617-panels-as-devices.md#port-0
   * @decision .agents/decisions/261210_222556-worker-channels.md#the-control-channel
   * @decision .agents/decisions/261212_044259-log-entry-bounds.md#where-messages-are-cut
   * @decision .agents/decisions/261226_221627-listener-handover.md#which-listeners-share-their-port
   */
  onAsk(instance: Instance, ask: ReserveAsk): Promise<Reservation> {
    const device = instance.slot;
    const { hostname, declared, ordinal, port } = ask;
    const host = cutMessage(hostname);
    const listener = `${host}:${port}`;
    const same = (a: Omit<InheritedListener, "held">) =>
      a.hostname === hostname && a.declared === declared && a.ordinal === ordinal;
    if (this.#addresses.get(instance)?.some(same) === true) {
      const message = `${device}: ctx.serve: the instance asked twice for listener ${ordinal} of ${host}:${declared}`;
      return Promise.reject(new RackError("RACK_HOOK_FAILED", message, { listener }));
    }
    const refusal = refusalOf(hostname, listenerPlatform());
    if (refusal !== undefined) {
      const message = `${device}: ctx.serve: ${refusal}`;
      return Promise.reject(new RackError("RACK_HOOK_FAILED", message, { listener }));
    }
    for (const [other, addresses] of this.#addresses) {
      const clash = addresses.find(
        (a) => a.port === port && (other === instance || a.device !== device),
      );
      if (clash !== undefined) {
        const message = `${device}: ctx.serve: ${listener} is taken by ${clash.device}`;
        return Promise.reject(
          new RackError("RACK_HOOK_FAILED", message, { listener, holder: clash.device }),
        );
      }
    }
    let addresses = this.#addresses.get(instance);
    if (addresses === undefined) {
      addresses = [];
      this.#addresses.set(instance, addresses);
      // The thread holds its ports until it stops, even after its Worker is gone.
      void instance.closed.then(() => this.#addresses.delete(instance));
    }
    addresses.push({ device, hostname, declared, ordinal, port, shared: false });
    // Kept for the device's later instances, which reserve the same address again.
    const ports = this.#ports.get(device) ?? [];
    const kept = ports.find(same);
    if (kept === undefined) ports.push({ hostname, declared, ordinal, port });
    else kept.port = port;
    this.#ports.set(device, ports);
    const guarded = this.#guards.has(port) && !guardable(hostname, listenerPlatform());
    return Promise.resolve({ guarded });
  }

  /**
   * The listeners a device's next instance takes over: the ports its earlier instances got, and
   * whether an instance of the device listens on each now.
   *
   * @decision .agents/decisions/261118_070617-panels-as-devices.md#port-0
   */
  #inherited(device: string): InheritedListener[] {
    return (this.#ports.get(device) ?? []).map((kept) => ({
      ...kept,
      held: this.#listensAt(device, kept.port),
    }));
  }

  /** Whether a running instance of a device listens on a port. */
  #listensAt(device: string, port: number): boolean {
    for (const instance of this.#addresses.keys()) {
      if (!instance.dead && instance.slot === device && listensAt(instance, port)) return true;
    }
    return false;
  }

  /**
   * Lets go of the guards of the ports that no device of the rack has any more, and forgets the
   * ports of the devices that have left, as an operation, a reset, or a fallback ends: until then,
   * an instance that starts can still be to reserve its ports, and a change can go back. A device
   * has the ports of its instances, until their threads have stopped, and while it has none, as
   * between two of them or once it is faulted, those that the rack keeps for its next one.
   *
   * @decision .agents/decisions/261226_221627-listener-handover.md#guards-on-windows
   */
  #freePorts(): void {
    const ports = new Set<number>();
    for (const addresses of this.#addresses.values()) {
      for (const { port } of addresses) ports.add(port);
    }
    for (const [device, kept] of this.#ports) {
      const slot = this.#slots.get(device);
      if (slot === undefined) this.#ports.delete(device);
      else if (slot.installed === null) for (const { port } of kept) ports.add(port);
    }
    this.#guards.keep(ports);
  }

  /** Removes the slot of a device that has no instance left, and what the rack keeps for one. */
  #dropSlot(device: string): void {
    this.#slots.delete(device);
    this.#backplane.forget(device);
    this.#ports.delete(device);
  }

  /**
   * How those listeners of an instance bind that don't listen: with the port shared where no
   * program of another user can join it, and alone elsewhere. A port on which nothing of the rack
   * listens gets its guard first, or loses the one that would be in the way.
   *
   * @param other Another instance of the device, whose listeners may still have their ports: only
   *   those bind then that can do so beside them.
   * @decision .agents/decisions/261226_221627-listener-handover.md#which-listeners-share-their-port
   */
  #ordersFor(instance: Instance, other?: Instance): ListenOrder[] {
    const platform = listenerPlatform();
    const orders: ListenOrder[] = [];
    for (const address of this.#addresses.get(instance) ?? []) {
      const { device, hostname, port } = address;
      if (listensAt(instance, port) !== false) continue;
      const there =
        other !== undefined && listensAt(other, port)
          ? this.#addresses.get(other)?.find((each) => each.port === port)
          : undefined;
      const guarded =
        there === undefined ? this.#guards.guard(device, hostname, port) : this.#guards.has(port);
      const shared = sharesPort(hostname, platform, guarded);
      if (there !== undefined && !(there.shared && shared)) continue;
      address.shared = shared;
      const neighbor = shared ? undefined : neighborOf(hostname, platform);
      orders.push({ port, shared, ...(neighbor === undefined ? {} : { neighbor }) });
    }
    return orders;
  }

  /** Runs `powerOn`, handing the instance the listeners of the device's earlier instances. */
  #powerOnHook(instance: Instance): Promise<unknown> {
    instance.began = performance.now();
    const listeners = this.#inherited(instance.slot);
    return instance.hook("powerOn", this.#hookTimeout, { listeners });
  }

  /**
   * Puts an instance's listeners into service: those that don't listen bind. Logs `listening`
   * for each, unless `quiet`, as in a hot swap, which logs the handover instead.
   *
   * @param beside Another instance of the device that may listen: only those bind that can do so
   *   beside its listeners.
   * @returns The URLs of the listeners that bound.
   * @throws RackError `RACK_HOOK_FAILED` when a bind fails, as when `activate` fails.
   * @decision .agents/decisions/261118_070617-panels-as-devices.md#when-listeners-listen
   */
  async #listen(instance: Instance, quiet = false, beside?: Instance): Promise<string[]> {
    if (instance.dead) return [];
    const listeners = this.#ordersFor(instance, beside);
    if (listeners.length === 0) return [];
    const request = { op: "listen" as const, listeners };
    const bound = (await instance.request(request, this.#hookTimeout)) as string[];
    if (!quiet) for (const url of bound) this.#log("info", "listening", { url }, instance.slot);
    return bound;
  }

  /**
   * Takes an instance's listeners out of service: they stop listening, the requests that wait
   * for the install get 503, and the WebSockets close with `code` once their messages in flight
   * are handled.
   *
   * @param options `log` logs `listener closed` for each, as when no other instance takes it
   *   over; `again` stops them only if they could listen again, as when the next instance fails;
   *   `within` is how long the instance has to confirm the stop, `hookTimeout` by default; and
   *   `late` asks an instance also when it hasn't told that one listens, as one that answered no
   *   request to listen, which it can still carry out.
   * @returns The URLs of the listeners that stopped, or `undefined` when the instance didn't
   *   confirm the stop: it didn't answer in time, or failed on the way.
   * @throws RackError `RACK_HOOK_FAILED` with `again`, when another program would keep one from
   *   listening again; all of them listen on.
   * @decision .agents/decisions/261118_070617-panels-as-devices.md#when-listeners-listen
   */
  async #unlisten(
    instance: Instance,
    code: number,
    options: { log?: boolean; again?: boolean; within?: number; late?: boolean } = {},
  ): Promise<string[] | undefined> {
    const { log = false, again = false, within = this.#hookTimeout, late = false } = options;
    const { listenerReports: reports } = instance;
    if (instance.dead || !reports.some((r) => late || r.listening)) return [];
    let stopped: string[];
    try {
      const request = { op: "unlisten" as const, code, again };
      stopped = (await instance.request(request, within)) as string[];
    } catch (error) {
      // An instance that is gone took its listeners with it.
      if (instance.dead) return [];
      // A refusal comes before any of them has stopped. Another failure, as of a `close` of the
      // device's own on a WebSocket, can come after, and must not keep the caller from going on.
      const refused = again && !timedOut(error) && asRackError(error).code === "RACK_HOOK_FAILED";
      if (refused) throw error;
      return undefined;
    }
    if (log) {
      for (const url of stopped) this.#log("info", "listener closed", { url }, instance.slot);
    }
    return stopped;
  }

  /**
   * The listeners of an instance as `status()` shows them; with `listening`, those that listen.
   * Each read gets certificates of its own, since the instance keeps the ones that its Worker
   * reported.
   *
   * @decision .agents/decisions/261210_222701-error-data-in-reports.md#fresh-objects
   */
  #listenerStatus(instance: Instance | null, listening = false): ListenerStatus[] {
    if (instance === null) return [];
    return instance.listeners
      .filter((l) => !listening || l.listening)
      .map(({ url, certificates, requests, webSockets }) => ({
        url,
        certificates: certificates.map((certificate) => ({ ...certificate })),
        requests,
        webSockets,
      }));
  }

  onExit(instance: Instance, deliberate: boolean, detail: string): void {
    this.#instances.delete(instance);
    for (const { url } of instance.listenerReports.filter((r) => r.listening)) {
      this.#log("info", "listener closed", { url }, instance.slot);
    }
    const message = `${instance.slot}: instance ${detail}`;
    if (deliberate) {
      this.#backplane.disconnect(instance, "RACK_LINK_DOWN", message);
      return;
    }
    const slot = this.#slotOf(instance);
    this.#takeOut(slot, instance, message);
    // The rack waits for what ends after the crash, as for the thread of an instance that it ends,
    // before the device starts again: a chassis child's process group, which its bridge reports
    // after the exit. A sled Worker's thread has stopped already.
    // @decision .agents/decisions/261210_142909-chassis-processes.md#what-ends-with-an-instance
    if (instance.fru !== undefined) void this.#end(instance, instance.fru.name);
    this.#log("error", `${instance.slot} crashed: ${detail}`, {
      firmware: instance.firmware.hash,
    });
    if (this.#phase === "starting") {
      // An instance that no slot holds, such as one that a scan loaded to read its FRU data,
      // fails the request that loaded it, which decides what its exit means.
      // @decision .agents/decisions/261121_065823-hot-plug-directories.md#failures
      if (this.#slots.get(instance.slot)?.installed !== instance) return;
      if (this.#slots.get(instance.slot)?.hotplug) {
        this.#startCrashes.set(instance.slot, new RackError("RACK_DEVICE_FAULT", message));
        return;
      }
      if (this.#startFault === undefined) {
        this.#startFault = new RackError("RACK_DEVICE_FAULT", message);
        this.#startFaultFirmware = instance.firmware;
      }
      return;
    }
    if (slot === undefined) return;
    this.#crashed(slot, instance, reportedOf(new RackError("RACK_DEVICE_FAULT", message)));
  }

  /**
   * A watchdog of an active instance bit. Its calls fail at once and the instance is gone, as
   * after a crash, but the slot recovers only once the Worker's thread has stopped, so that two
   * instances of the device never run at the same time. A thread blocked in native code that
   * doesn't stop within `hookTimeout` leaves the slot faulted.
   *
   * The message, which the line, the error, and the calls in flight share, holds the watchdog's
   * name cut to 16,384 characters, and the error's data the whole name, which nothing joins or
   * posts.
   *
   * @decision .agents/decisions/261117_062959-watchdog.md#biting
   * @decision .agents/decisions/261212_044259-log-entry-bounds.md#where-messages-are-cut
   */
  onBite(instance: Instance, name: string, timeout: number): void {
    const message = `${instance.slot}: watchdog "${cutMessage(name)}" was not fed for ${timeout} ms`;
    const bite = new RackError("RACK_DEVICE_FAULT", message, { watchdog: name, timeout });
    this.#log("error", message, { firmware: instance.firmware.hash });
    const slot = this.#slotOf(instance);
    this.#takeOut(slot, instance, message);
    const stopped = this.#end(instance, instance.slot);
    if (this.#phase === "starting") {
      if (this.#slots.get(instance.slot)?.hotplug) {
        this.#startCrashes.set(instance.slot, bite);
        return;
      }
      this.#startFault ??= bite;
      return;
    }
    if (slot === undefined) return;
    const error = reportedOf(bite);
    if (slot.busy) {
      // A running swap installs its new instance, or resets the slot when it fails.
      this.#crashed(slot, instance, error);
      return;
    }
    slot.busy = true;
    slot.state = "resetting";
    slot.error = error;
    void stopped.then((closed) => {
      slot.busy = false;
      if (this.#phase !== "running" || gone(slot) || slot.installed !== null) return;
      if (closed) {
        this.#crashed(slot, instance, error);
        return;
      }
      slot.state = "faulted";
      this.#emit({
        type: "fault",
        device: slot.name,
        firmware: instance.firmware.hash,
        error,
        reset: false,
      });
      if (instance.form === "chassis") {
        // @decision .agents/decisions/261211_025602-chassis-details.md#stuck-instances
        this.#log(
          "error",
          `${slot.name} faulted: its process did not end within ${this.#hookTimeout} ms of the watchdog, so it is stuck. A swap or a restart brings the device back once the process and its group end.`,
          instance.pid === undefined ? undefined : { pid: instance.pid },
        );
        return;
      }
      this.#log(
        "error",
        `${slot.name} faulted: its Worker did not stop within ${this.#hookTimeout} ms of the watchdog, so its thread is stuck in native code. A swap or a restart brings the device back once the thread stops; only a restart of the rack reclaims a thread that never stops.`,
      );
    });
  }

  /** The slot that an instance serves in, while the rack runs. */
  #slotOf(instance: Instance): Slot | undefined {
    const slot = this.#slots.get(instance.slot);
    return this.#phase === "running" && slot?.installed === instance ? slot : undefined;
  }

  /**
   * Takes an instance that has crashed, or that the rack ends as after a crash, out of its slot, and
   * fails its calls in flight with the code of a crash, before its exit reports the rest. While an
   * operation replaces the device, the calls and the events that come from now on wait for the next
   * instance, or until the operation has failed.
   *
   * That hold goes out before the links go: a device can call again as soon as its call has failed,
   * and one whose events the instance heard keeps none for it without a link or a hold.
   *
   * @param slot The slot that it serves in, if any: it can end before it is installed, or once
   *   another instance has replaced it.
   * @decision .agents/decisions/261227_210334-hot-swaps-of-hung-devices.md#calls-and-events-once-the-old-instance-is-gone
   */
  #takeOut(slot: Slot | undefined, instance: Instance, message: string): void {
    if (slot !== undefined) {
      fill(slot, null);
      instance.active = false;
      if (slot.state === "swapping") void this.#backplane.hold(slot);
    }
    this.#backplane.disconnect(instance, "RACK_DEVICE_FAULT", message);
  }

  /**
   * Counts the crash of a slot's instance, whose watchdog may have bitten, and recovers the slot.
   *
   * @param error The crash, as the JSON text of its reported form.
   */
  #crashed(slot: Slot, instance: Instance, error: string): void {
    this.#keepGoodRun(slot, instance);
    slot.longestWatchdog = instance.longestWatchdog;
    // @decision .agents/decisions/261224_055131-starting-once-providers-run.md#after-a-crash
    this.#countCrash(slot, instance, error, !this.#lacked(slot, slot.failed));
    slot.startsServed = this.#comingBack(slot).some(({ turned }) => turned < instance.began);
    // A running swap installs its new instance, or recovers the slot when it fails.
    // @decision .agents/decisions/261115_222025-p0-api-details.md#resets
    if (!slot.busy) this.#recover(slot);
    // An operation that still holds the slot recovers it later, and nothing serves until then.
    // @decision .agents/decisions/261227_041229-crash-after-hot-swap.md#what-an-operator-sees
    else if (slot.state === "online" || slot.state === "degraded") slot.state = "resetting";
  }

  // ---- Start and stop ----

  async start(): Promise<void> {
    this.#logOptions();
    try {
      await this.#powerUpFallingBack();
      this.#settleKnownGood();
      this.#phase = "running";
      // A plan file can keep a device below one that a newer every need of it should reach.
      // @decision .agents/decisions/261223_010700-where-devices-sit.md#when-the-devices-move
      await this.#settle();
      await this.#logHotplugStart();
      const control = this.#controlOption;
      if (control !== undefined && control !== false) {
        const handle = this.handle();
        const { port, token } = control === true ? {} : control;
        this.#control = await openControl(handle, {
          baseDir: this.#baseDir,
          ...(port === undefined ? {} : { port }),
          ...(token === undefined ? {} : { token }),
          stop: () => void handle.stop(),
          log: (level, message, data) => this.#log(level, message, data),
        });
        this.#log("info", "control listening", { address: this.#control.address });
        await this.#sweepFirmware();
      }
      this.#log("info", `rack ${this.#manifest.name} started`, { devices: this.#slots.size });
    } catch (error) {
      await this.#abortStart();
      throw error;
    }
  }

  /**
   * Logs the options that the manifest gives, and those of them that `start()` gave another value.
   *
   * @decision .agents/decisions/261227_205737-start-options-in-the-manifest.md#what-an-operator-sees
   */
  #logOptions(): void {
    const manifest = optionsOfManifest(this.#manifest.name, this.#manifest.options);
    const replaced = optionsReplaced(this.#given, manifest);
    const given = listOptions(manifest);
    const instead = listOptions(replaced);
    if (instead !== "") {
      this.#log("info", `the manifest's options: ${given}; replaced at the start: ${instead}`, {
        manifest,
        replaced,
      });
    } else if (given !== "") {
      this.#log("info", `the manifest's options: ${given}`, { manifest });
    }
  }

  /**
   * Powers every device on. In an executable, a device whose outside file fails while the rack
   * starts runs its packaged firmware: the rack powers off what it started, and starts again with
   * that file's packaged firmware, until it starts, or fails as it would under `rack start`. Each
   * new start has one outside file fewer, so there are at most as many as outside files.
   *
   * @decision .agents/decisions/261120_011627-single-executables.md#falling-back
   */
  async #powerUpFallingBack(): Promise<void> {
    for (;;) {
      try {
        await this.#powerUp();
        return;
      } catch (error) {
        await this.#abortStart(true);
        const fallen = await this.#fallingBack(error);
        if (fallen.size === 0) throw error instanceof OutsideFailure ? error.failure : error;
        for (const [source, why] of fallen) this.#fellBack.set(source, why);
        this.#resetStart();
      }
    }
  }

  /** Boots, wires, and powers on every device, from the bottom up. */
  async #powerUp(): Promise<void> {
    const planText = await this.#prepare();
    if (planText !== undefined) await writeWhole(this.#planPath(), planText);
    for (const slot of this.#ordered()) {
      const instance = slot.installed as Instance;
      if (slot.removed) continue;
      try {
        // Links to the devices below exist already; this links the devices above to it.
        await this.#backplane.connect(instance);
        await this.#backplane.install(slot, instance, null);
        await this.#powerOn(instance);
      } catch (error) {
        if (slot.hotplug) {
          await this.#dropHotplugGroup(slot, error);
          continue;
        }
        throw this.#outsideFailure(instance.firmware, error);
      }
      await this.#dropCrashedHotplug();
      if (slot.removed) continue;
      this.#throwStartFault();
      slot.state = "online";
      this.#powered(instance);
    }
    await this.#dropCrashedHotplug();
    this.#throwStartFault();
  }

  /**
   * Reads, before any device boots, how the rack of an executable would run without its outside
   * files: what the packaged firmware of each declares, or why it can't be read, and for a scanned
   * rack the plan that this gives, in which a device can be made from another file.
   *
   * @param entries The devices to start.
   * @param files What the scan of a scanned rack read.
   * @param builds The firmware from which each file starts.
   * @returns How each device that has packaged firmware would run; none outside an executable.
   * @decision .agents/decisions/261223_033214-contracts-that-move-between-devices.md#what-falls-back-together
   */
  async #readPackaged(
    entries: readonly Entry[],
    files: readonly ReadFile[],
    builds: ReadonlyMap<string, Promise<Firmware>>,
  ): Promise<(PackagedRun | undefined)[]> {
    if (this.#packaged === undefined) return [];
    const read = await Promise.all(
      files.map(async (file) => {
        const firmware = this.#packagedFor(file.source);
        if (firmware === undefined || firmware.hash === file.firmware.hash) return file;
        const given = await this.#describeScanned(firmware, file.form, file, files).catch(
          asRackError,
        );
        if (!(given instanceof RackError)) return { ...file, firmware, fru: given.fru };
        this.#noteUnread(file.source, given);
        return file;
      }),
    );
    let models: Map<string, ModelSource> | undefined;
    if (this.#manifest.scan !== undefined) {
      try {
        models = modelsOf(read);
        this.#packagedPlan = this.#computePlan(models);
      } catch {
        // The files make no plan without the outside ones, such as where one can't be read, so each
        // device counts as made from its own.
      }
    }
    return Promise.all(
      entries.map(async ({ source, spec }) => {
        const there = this.#packagedPlan?.instances.find(({ name }) => name === spec.name);
        const model = there && models?.get(there.model);
        const from = model?.source ?? source;
        const firmware = this.#packagedFor(from);
        // A file that doesn't build fails the start.
        const runs = await builds.get(source)?.catch(() => undefined);
        if (firmware === undefined || runs === undefined) return undefined;
        const form = (model ?? spec).form ?? "sled";
        const config = there && models ? this.#configFor(there, models) : spec.config;
        if (firmware.hash === runs.hash) return { firmware, form, config, fru: undefined };
        const fru =
          this.#unread.get(from) ??
          (await this.#describe(firmware, config, form).catch(asRackError));
        if (fru instanceof RackError) this.#noteUnread(from, fru);
        return { firmware, form, config, fru };
      }),
    );
  }

  /**
   * Keeps why the packaged firmware of a device file didn't load, so that this start waits for it
   * once. Firmware that loaded is read again: it can give its needs for another configuration.
   */
  #noteUnread(source: string, failure: RackError): void {
    if (!(failure instanceof NeedsFailure)) this.#unread.set(source, failure);
  }

  /**
   * The outside files to start from their packaged firmware after a start that failed: the one
   * that failed, or, for a layout, a wiring, or a plan that didn't fit, each whose firmware
   * declares another model, height, priority, needs, or ports than its packaged firmware.
   */
  async #fallingBack(error: unknown): Promise<Map<string, Fallen>> {
    const fallen = new Map<string, Fallen>();
    if (error instanceof OutsideFailure) {
      fallen.set(error.source, { failure: error.failure, from: error.from });
      return fallen;
    }
    if (!(error instanceof RackError) || error.code !== "RACK_MANIFEST") return fallen;
    await Promise.all(
      [...this.#outsideFrus].map(async ([source, outside]) => {
        const firmware = this.#packagedFor(source);
        // Reading one again that didn't load can wait as long again.
        if (firmware === undefined || this.#unread.has(source)) return;
        let fru: Fru;
        try {
          // In the device's form, as everything that loads its code.
          // @decision .agents/decisions/261210_082430-chassis-form.md#declaring-the-form
          fru = await this.#describe(firmware, outside.config, outside.form);
        } catch {
          // The packaged firmware can't be read either, so it can't take the file's place.
          return;
        }
        if (!sameDeclarations(fru, outside.fru)) {
          fallen.set(source, { failure: error, from: outside.hash });
        }
      }),
    );
    return fallen;
  }

  /** Makes the rack ready to start again, after a start that it powered off. */
  #resetStart(): void {
    this.#phase = "starting";
    this.#startFault = undefined;
    this.#startFaultFirmware = undefined;
    this.#startCrashes.clear();
    this.#plan = undefined;
    this.#patch = this.#manifest.patch;
    this.#ports.clear();
    this.#guards.clear();
    this.#forgetOutside();
  }

  /** Drops what the rack kept of the outside files, and of the packaged rack, for its start. */
  #forgetOutside(): void {
    this.#outsideFrus.clear();
    this.#packagedRuns.clear();
    this.#packagedPlan = undefined;
    this.#unread.clear();
  }

  /**
   * Sets each device's known-good firmware once the rack started: the firmware it started with, or
   * in an executable the packaged one that it would run without the outside files. There, a device
   * that runs another one starts on probation, as after a reload that brought the files to the
   * packaged rack, and a device whose outside file failed is `degraded`, with a record of its
   * fallback. One whose packaged firmware can't be read has none to fall back to.
   *
   * @decision .agents/decisions/261120_011627-single-executables.md#falling-back
   * @decision .agents/decisions/261223_033214-contracts-that-move-between-devices.md#what-falls-back-together
   */
  #settleKnownGood(): void {
    for (const slot of this.#slots.values()) {
      const good = ranAs(slot);
      this.#knownGood.set(slot.name, good);
      if (this.#packagedFor(slot.source) === undefined) continue;
      const run = this.#packagedRuns.get(slot.name);
      if (run?.fru instanceof RackError) {
        this.#log(
          "warn",
          `${slot.name} can't fall back to its packaged firmware: ${cutMessage(run.fru.message)}`,
          { file: run.firmware.source, code: run.fru.code },
        );
      } else if (run !== undefined) {
        const { firmware, form, config, fru } = run;
        const as = fru === undefined ? good.ran : { fru, wiring: new Map<string, Wire>() };
        this.#knownGood.set(slot.name, { firmware, ran: { ...as, form, config } });
      }
      const fell = this.#fellBack.get(slot.source);
      if (fell !== undefined) {
        const error = reportedOf(fell.failure);
        slot.state = "degraded";
        slot.error = error;
        // The log line holds up to 16,384 characters of the message, cut before it is joined;
        // the slot and the record its reported form.
        // @decision .agents/decisions/261210_222701-error-data-in-reports.md#where-the-reported-form-applies
        // @decision .agents/decisions/261212_044259-log-entry-bounds.md#where-messages-are-cut
        this.#log(
          "warn",
          `${slot.name} runs its packaged firmware: ${cutMessage(fell.failure.message)}`,
          { file: slot.source, code: fell.failure.code },
        );
        const context = { cause: "fallback" as const, started: Date.now(), crash: error };
        updates.run(context, () =>
          this.#emit({
            type: "swap",
            device: slot.name,
            action: "swap",
            mode: "restart",
            from: fell.from,
            to: slot.firmware.hash,
          }),
        );
      } else if (slot.firmware.packaged !== true) {
        this.#log("info", `${slot.name} runs ${slot.source}`, { firmware: slot.firmware.hash });
      }
    }
    const runs = [...this.#packagedRuns.values()];
    for (const [source, { code, message }] of this.#unread) {
      // The entries above name the others, by their devices.
      if (runs.some(({ firmware }) => firmware.source === source)) continue;
      this.#log(
        "warn",
        `packaged firmware that no device uses can't be read: ${cutMessage(message)}`,
        { file: source, code },
      );
    }
    const updated = [...this.#slots.values()].filter((slot) => !this.#runsKnownGood(slot));
    if (updated.length > 0) this.#keepPackagedRun();
    this.#fellBack.clear();
    this.#forgetOutside();
    for (const { name } of updated) this.#startProbation([name]);
    for (const name of this.#slots.keys()) this.#bind(name);
  }

  /**
   * Keeps for each device the wires that it would have without the outside files, as those of its
   * run before they came: the ones that a start gives it then, and for the other needs the ones
   * that a fallback of all of them would give. A need that this gives none stays at its provider,
   * where the packaged firmware of that one gives the connector by another port, unless the
   * configuration names another device's.
   */
  #keepPackagedRun(): void {
    const slots = [...this.#slots.values()];
    const goodOf = ({ name }: Slot) => this.#knownGood.get(name) as KnownGood;
    const frus = new Map(slots.map((slot) => [slot.name, goodOf(slot).ran.fru]));
    const run = new Map<string, Wired>();
    for (const slot of slots) {
      const { name } = slot;
      const { fru } = goodOf(slot).ran;
      run.set(name, { name, fru, wiring: this.#packagedWires(slot, fru, frus) });
    }
    for (const slot of slots) {
      const { name } = slot;
      const { fru, wiring: started } = run.get(name) as Wired;
      const wiring = this.#fallbackWires(slot, fru, run, true, new Map(started));
      for (const [need, { provider }] of slot.wiring) {
        const info = fru.needs[need];
        const given = frus.get(provider);
        if (info === undefined || given === undefined || wiring.has(need)) continue;
        const named = this.#namedFor(name, need, info);
        if (named !== undefined && wireTo(named).provider !== provider) continue;
        const [port, other] = portsFor(given, info);
        if (port !== undefined && other === undefined) wiring.set(need, { provider, port });
      }
      goodOf(slot).ran = { ...goodOf(slot).ran, wiring };
    }
  }

  /**
   * The wires that a start without the outside files would give a device, as far as their providers
   * run here: by the plan that a scanned rack would have, and in one placed by hand by the patches,
   * or to the only port below the device.
   *
   * @param frus What the packaged firmware of each device declares.
   */
  #packagedWires(
    { name, u, config }: Slot,
    fru: Fru,
    frus: ReadonlyMap<string, Fru>,
  ): Map<string, Wire> {
    const planned = this.#packagedPlan?.instances.find((instance) => instance.name === name);
    const wiring = new Map<string, Wire>();
    for (const [need, info] of Object.entries(fru.needs)) {
      if (info.every) continue;
      let wire = planned?.wiring[need];
      if (this.#manifest.scan === undefined) {
        const alone = { ...fru, needs: { [need]: info } };
        try {
          const wires = this.#wire({ name, u, fru: alone, config, wiring: new Map() }, frus);
          wire = wires.get(need);
        } catch {
          // Such a start fails here, so the rule of a fallback finds the provider.
        }
      }
      if (wire !== undefined && fits(frus.get(wire.provider)?.provides[wire.port], info)) {
        wiring.set(need, wire);
      }
    }
    return wiring;
  }

  /**
   * Works out the plan without powering anything on: boots and wires every device the way
   * `start()` does, reports the plan, and terminates the instances again.
   */
  async dryRun(write: boolean): Promise<PlanReport> {
    try {
      await this.#prepare();
      const scanned = this.#plan;
      if (scanned === undefined) {
        const instances = this.#ordered().map((slot) => ({
          name: slot.name,
          model: slot.model,
          owner: this.#owners().get(slot.name),
          u: slot.u,
          height: slot.height,
          wiring: Object.fromEntries(slot.wiring),
        }));
        return {
          text: formatPlan(this.#manifest.name, { instances, unused: [] }),
          unused: [],
          file: undefined,
          hotplug: [],
          leftOut: [],
        };
      }
      const path = this.#planPath();
      const text = formatPlan(this.#manifest.name, scanned);
      const file = { path, state: "missing" as PlanFileState, differences: [] as string[] };
      const existing = Bun.file(path);
      if (await existing.exists()) {
        const fit = fitPlan(
          parsePlan(await existing.text(), basename(path)),
          scanned,
          this.#manifest.size,
        );
        if (!fit.fits) file.differences = fit.differences;
        file.state = !fit.fits ? "differs" : fit.sameOrder ? "fits" : "reordered";
      }
      if (write) {
        await writeWhole(path, text);
        file.state = "fits";
        file.differences = [];
      }
      // @decision .agents/decisions/261121_065823-hot-plug-directories.md#observation
      const hotplug = (this.#running ?? [])
        .filter((instance) => instance.hotplug)
        .map(formatInstance);
      const leftOut = [...this.#leftOut].map(([source, { reason }]) => ({
        path: relative(this.#baseDir, source),
        reason,
      }));
      return { text, unused: [...scanned.unused], file, hotplug, leftOut };
    } finally {
      await this.#abortStart();
    }
  }

  /**
   * Builds a device file and reads what it declares, as planning does, without starting a rack,
   * and so without the warning that the rack runs as process 1, which a rack gives once for each
   * of its starts, as one that its caller starts next does.
   *
   * @param source The device file: a path relative to the base directory, or a `file:` URL.
   * @param config The configuration that needs computed from the configuration come from.
   * @param form The form to load the file in, as everything that loads a device's code does.
   * @throws RackError `RACK_MANIFEST` when the file doesn't build or load as a device.
   * @decision .agents/decisions/261210_082430-chassis-form.md#declaring-the-form
   * @decision .agents/decisions/261211_025602-chassis-details.md#the-log
   */
  async describeFile(source: string | URL, config: unknown, form: Form = "sled"): Promise<Fru> {
    // As if it had warned already, so that a chassis reading doesn't.
    this.#warnedProcessOne = true;
    try {
      const firmware = await this.#build(resolveSource(source, this.#baseDir)).catch(
        (error: unknown) => {
          throw new RackError("RACK_MANIFEST", messageOf(error));
        },
      );
      return await this.#describe(firmware, config, form);
    } finally {
      await this.#abortStart();
    }
  }

  /**
   * Boots and wires every device of the manifest, or of a scanned rack's plan, without powering
   * any on.
   *
   * @returns The new text of the plan file when it is to be written.
   */
  async #prepare(): Promise<string | undefined> {
    const builds = new Map<string, Promise<Firmware>>();
    let entries: Entry[];
    let files: ReadFile[] = [];
    let planText: string | undefined;
    if (this.#manifest.scan === undefined) {
      entries = this.#manifest.slots.map(({ u, spec }) => ({
        u,
        spec,
        source: resolveSource(spec.source, this.#baseDir),
      }));
    } else {
      ({ entries, files, planText } = await this.#planScanned(builds));
    }
    for (const { source } of entries) {
      if (!builds.has(source)) builds.set(source, this.#build(source));
    }
    await Promise.allSettled(builds.values());
    // Before any device boots: from then on, the crash of any fails the start, so nothing holds
    // it up.
    const packaged = await this.#readPackaged(entries, files, builds);
    const booted = await Promise.allSettled(
      entries.map(async (entry, i) => {
        const firmware = await builds.get(entry.source)?.catch((error: unknown) => {
          throw this.#buildFailure(entry.source, error);
        });
        if (firmware === undefined) throw new RackError("RACK_MANIFEST", "missing firmware");
        const instance = await this.#boot(
          firmware,
          entry.spec.name,
          entry.u,
          entry.spec.config,
          "RACK_MANIFEST",
          entry.spec.form ?? "sled",
        ).catch((error: unknown) => {
          throw this.#outsideFailure(firmware, error);
        });
        this.#noteOutside(
          entry.source,
          firmware,
          instance.fru as Fru,
          entry.spec.config,
          instance.form,
        );
        return {
          u: entry.u,
          config: entry.spec.config,
          firmware,
          instance,
          hotplug: entry.hotplug === true,
          owner: entry.owner,
          packaged: packaged[i],
        };
      }),
    );
    // A hot-plug instance that doesn't boot leaves out its group: its device and the copies
    // that the device owns, which nothing else needs.
    // @decision .agents/decisions/261121_065823-hot-plug-directories.md#failures
    const failed = new Set<string>();
    booted.forEach((result, i) => {
      const entry = entries[i] as Entry;
      if (result.status !== "rejected") return;
      if (entry.group === undefined) throw result.reason;
      failed.add(entry.group);
      const device = entries.find((other) => other.spec.name === entry.group);
      this.#leaveOut(device?.source ?? entry.source, result.reason);
    });
    const ready: Booted[] = [];
    for (const [i, result] of booted.entries()) {
      if (result.status !== "fulfilled") continue;
      const group = (entries[i] as Entry).group;
      if (group !== undefined && failed.has(group)) {
        await this.#end(result.value.instance, (entries[i] as Entry).spec.name ?? group);
        continue;
      }
      ready.push(result.value);
    }
    this.#assemble(ready);
    // What a device would run without the outside files counts as given to it too, so that code
    // which the manifest puts in a child process stays in one after the device went back to it.
    // @decision .agents/decisions/261222_235822-new-instances-in-the-declared-form.md#which-form-a-new-instance-starts-in
    for (const [name, { form, firmware }] of this.#packagedRuns) {
      await this.#give(name, form, firmware.source, firmware.hash);
    }
    for (const { name, form, firmware } of this.#slots.values()) {
      await this.#give(name, form, firmware.source, firmware.hash);
    }
    return planText;
  }

  // ---- Scanned racks ----

  /**
   * Scans the devices of a scanned rack, works out its plan, and lets the plan file decide which
   * plan runs.
   *
   * @returns The slots to boot, the device files, and the new text of the plan file when it is to
   *   be written.
   */
  async #planScanned(
    builds: Map<string, Promise<Firmware>>,
  ): Promise<{ entries: Entry[]; files: ReadFile[]; planText: string | undefined }> {
    const files = await this.#scanFiles(builds);
    const models = modelsOf(files);
    this.#fixedModels = models;
    const computed = this.#computePlan(models);
    const { plan, write } = await this.#choosePlan(computed);
    this.#plan = plan;
    const layout = await this.#withHotplug(plan, models, builds);
    this.#patch = patchesOf({ instances: layout.instances, unused: [] });
    const groups = groupsOf(layout.instances);
    const entries: Entry[] = layout.instances.map((instance) => {
      // Every instance of a model, a copy included, starts in the form of the model's file.
      // @decision .agents/decisions/261210_082430-chassis-form.md#declaring-the-form
      const { source, form } = layout.models.get(instance.model) as ModelSource;
      const config = this.#configFor(instance, layout.models);
      return {
        u: instance.u,
        spec: mountSpec(source, { name: instance.name, config, form }),
        source,
        hotplug: instance.hotplug,
        group: groups.get(instance.name),
        owner: instance.owner,
      };
    });
    return {
      entries,
      files,
      planText: write ? formatPlan(this.#manifest.name, plan) : undefined,
    };
  }

  /**
   * Places the hot-plug devices around the plan of the fixed instances, which it leaves as it is,
   * and warns of the chassis paths that cover none of the device files that the scan found.
   *
   * @param size The slots that the devices have: the rack's size, or up to where they end.
   * @returns The instances to run, fixed ones at their new slots, and the models of all of them.
   * @decision .agents/decisions/261121_065823-hot-plug-directories.md#where-hot-plug-devices-go
   * @decision .agents/decisions/261211_025602-chassis-details.md#a-chassis-path-that-covers-nothing
   */
  async #withHotplug(
    plan: Plan,
    fixed: ReadonlyMap<string, ModelSource>,
    builds: Map<string, Promise<Firmware>>,
    size: number = this.#manifest.size,
  ): Promise<{ instances: RunningInstance[]; models: Map<string, ModelSource> }> {
    const scan = this.#manifest.scan as ScanSpec;
    const fixedKeys = [...fixed.values()].map((model) => model.key);
    await this.#noteLedOut();
    if (scan.hotplug.length === 0) {
      this.#noteChassisCover(fixedKeys);
      return {
        instances: plan.instances.map((instance) => ({ ...instance, hotplug: false })),
        models: new Map(fixed),
      };
    }
    const { models: hot, keys } = await this.#scanHotplug(builds, fixed);
    this.#noteChassisCover([...fixedKeys, ...keys]);
    // The manifest names no hot-plug model, so that hot-plug devices leave the fixed plan as it
    // is; roots, patched() addresses, and routes fail in the fixed plan already.
    // @decision .agents/decisions/261121_065823-hot-plug-directories.md#hot-plug-directories
    for (const [key, value] of Object.entries(scan.use)) {
      const keyed = isConnectorId(key) ? undefined : key.slice(0, key.indexOf("."));
      for (const named of [keyed, value]) {
        if (named !== undefined && hot.has(named)) {
          throw new RackError(
            "RACK_MANIFEST",
            `use ${key}: ${named} is a hot-plug model, which the manifest can't name`,
          );
        }
      }
    }
    const types = new Map([...fixed].map(([name, model]) => [name, model.type]));
    // Only use entries by connector id apply to hot-plug devices, whose models the manifest
    // can't name.
    const use = Object.fromEntries(Object.entries(scan.use).filter(([key]) => isConnectorId(key)));
    const placed = placeHotplug({
      fixed: plan,
      types,
      hotplug: [...hot.values()].map((model) => model.type),
      use,
      size,
    });
    for (const [model, reason] of placed.leftOut) {
      const { source } = hot.get(model) as ModelSource;
      this.#leaveOutFile(source, reason, "RACK_MANIFEST");
    }
    this.#running = [...placed.instances];
    return { instances: [...placed.instances], models: new Map([...fixed, ...hot]) };
  }

  /**
   * Builds and describes the files of the hot-plug directories, under their model names, each in
   * its form. A file that doesn't build or load as a device, or whose model a model of `devices` or
   * another file has, is left out. A running hot-plug device whose file doesn't build or load now
   * keeps the model it runs, so that the reload leaves it on its firmware, `degraded`.
   *
   * @decision .agents/decisions/261121_065823-hot-plug-directories.md#failures
   * @decision .agents/decisions/261210_082430-chassis-form.md#declaring-the-form
   */
  async #scanHotplug(
    builds: Map<string, Promise<Firmware>>,
    fixed: ReadonlyMap<string, ModelSource>,
  ): Promise<{ models: Map<string, ModelSource>; keys: string[] }> {
    const scan = this.#manifest.scan as ScanSpec;
    this.#leftOut = new Map();
    // Each file once: a hot-plug directory can lie in another.
    const files = new Set<string>();
    for (const dir of scan.hotplug) {
      const path = resolvePath(this.#baseDir, dir);
      this.#checkHotplugDir(dir, path);
      const held = (await isDirectory(path)) ? await deviceFiles(path) : undefined;
      this.#hotplugFiles.set(dir, held?.length);
      for (const file of held ?? []) files.add(file);
    }
    const found = [...files];
    // Each file's form, before any of its code loads: a chassis path's, or the one that a spec in
    // devices gives it. A file is the one that its key names, so a spec that reaches it through a
    // symbolic link gives it its form too; its key is read anew, since the link can lead elsewhere
    // than at the last scan of devices. A chassis path also covers a file by its path through its
    // directory, which can be such a link.
    // @decision .agents/decisions/261211_025602-chassis-details.md#forms-in-a-scanned-rack
    // @decision .agents/decisions/261211_025602-chassis-details.md#what-a-chassis-path-covers
    // @decision .agents/decisions/261222_235822-new-instances-in-the-declared-form.md#hot-plug-files-and-chassis-paths
    const keys = await this.#fileKeys(found);
    const specs = scan.devices.flatMap((entry) =>
      typeof entry !== "string" && entry.form === "chassis"
        ? [resolveSource(entry.source, this.#baseDir)]
        : [],
    );
    const given = new Set(await this.#fileKeys(specs));
    const covered = (path: string) => coveringPath(path, scan.chassis) !== undefined;
    const forms = found.map((source, i): Form => {
      const key = keys[i] as string;
      const through = relative(this.#baseDir, source).replaceAll(sep, "/");
      return covered(key) || covered(through) || given.has(key) ? "chassis" : "sled";
    });
    for (const source of found) {
      if (!builds.has(source)) builds.set(source, this.#build(source));
    }
    const described = await Promise.all(
      found.map(async (source, i) => {
        const form = forms[i] as Form;
        try {
          const firmware = await (builds.get(source) as Promise<Firmware>);
          const { fru } = await this.#describeScanned(firmware, form);
          return { source, fru, form, key: keys[i] as string };
        } catch (error) {
          const running = [...this.#slots.values()].find(
            (slot) => slot.hotplug && !slot.removed && slot.source === source,
          );
          if (running !== undefined)
            return { source, fru: running.fru, form, key: keys[i] as string };
          this.#leaveOut(source, error);
          return undefined;
        }
      }),
    );
    const models = new Map<string, ModelSource>();
    const clashes = new Set<string>();
    for (const item of described) {
      if (item === undefined) continue;
      const name = item.fru.model;
      const other = models.get(name);
      if (fixed.has(name)) {
        const reason = `its model ${name} is the model of ${relative(this.#baseDir, (fixed.get(name) as ModelSource).source)} too`;
        this.#leaveOutFile(item.source, reason, "RACK_MANIFEST");
      } else if (other !== undefined || clashes.has(name)) {
        clashes.add(name);
        const reason = `another hot-plug file declares model ${name} too`;
        this.#leaveOutFile(item.source, reason, "RACK_MANIFEST");
        if (other !== undefined) this.#leaveOutFile(other.source, reason, "RACK_MANIFEST");
        models.delete(name);
      } else {
        const { fru } = item;
        models.set(name, {
          type: {
            name,
            height: fru.height,
            priority: fru.priority,
            needs: fru.needs,
            provides: fru.provides,
          },
          source: item.source,
          config: undefined,
          explicit: false,
          form: item.form,
          key: item.key,
        });
      }
    }
    return { models, keys };
  }

  /**
   * Warns of each hot-plug directory that a link leads out of the base directory, where no watch
   * sees a change: before the scan reads it, unless the scan before found it leading there too.
   *
   * @decision .agents/decisions/261217_111526-watches-of-hot-plug-directories.md#a-hot-plug-directory-that-a-link-leads-out-of-the-base-directory
   */
  async #noteLedOut(): Promise<void> {
    const before = new Map(this.#ledOut);
    this.#ledOut.clear();
    const { hotplug } = this.#manifest.scan as ScanSpec;
    if (hotplug.length === 0) return;
    const base = await realOf(this.#baseDir);
    for (const dir of hotplug) {
      // One whose real path can't be read, such as through a dangling link, holds no devices yet.
      const place = await realpath(resolvePath(this.#baseDir, dir)).catch(() => undefined);
      if (place === undefined || within(place, base)) continue;
      this.#ledOut.set(dir, place);
      if (before.get(dir) === place) continue;
      this.#log(
        "warn",
        `hot-plug directory ${dir}/ leads out of the base directory, to ${place}, where no watch sees a change: its changes apply at the next reload, such as rack ctl reload`,
        { dir, place },
      );
    }
  }

  /**
   * Checks that a hot-plug directory overlaps no directory of `devices`.
   *
   * @throws RackError `RACK_MANIFEST` when it does.
   */
  #checkHotplugDir(dir: string, path: string): void {
    const scan = this.#manifest.scan as ScanSpec;
    for (const entry of scan.devices) {
      if (typeof entry !== "string") continue;
      const other = resolvePath(this.#baseDir, entry);
      if (within(other, path) || within(path, other)) {
        throw new RackError(
          "RACK_MANIFEST",
          `hotplug directory ${dir} overlaps the devices directory ${entry}`,
        );
      }
    }
  }

  /**
   * Logs each hot-plug file that is left out: at the start, and at a reload when the file or
   * the reason changed.
   *
   * @decision .agents/decisions/261121_065823-hot-plug-directories.md#observation
   */
  async #logLeftOut(): Promise<void> {
    for (const [source, { reason, code }] of this.#leftOut) {
      const stamp = await stat(source).then(
        (info) => info.mtimeMs,
        () => 0,
      );
      const said = `${stamp} ${reason}`;
      if (this.#leftOutLogged.get(source) === said) continue;
      this.#leftOutLogged.set(source, said);
      this.#log("warn", `${relative(this.#baseDir, source)} left out: ${reason}`, { code });
    }
    for (const source of this.#leftOutLogged.keys()) {
      if (!this.#leftOut.has(source)) this.#leftOutLogged.delete(source);
    }
  }

  /**
   * Logs at start what each hot-plug directory holds, so that a mistyped path shows, and the
   * files left out.
   *
   * @decision .agents/decisions/261121_065823-hot-plug-directories.md#observation
   */
  async #logHotplugStart(): Promise<void> {
    for (const [dir, count] of this.#hotplugFiles) {
      if (count === undefined) this.#log("info", `hot-plug directory ${dir}/ doesn't exist`);
      else if (count === 1) this.#log("info", `hot-plug directory ${dir}/ holds 1 device file`);
      else this.#log("info", `hot-plug directory ${dir}/ holds ${count} device files`);
    }
    await this.#logLeftOut();
  }

  /**
   * Leaves out a hot-plug file whose device failed: as the rack read what it declares, or as the
   * rack started or plugged it.
   */
  #leaveOut(source: string, error: unknown): void {
    this.#leaveOutFile(source, messageOf(error), codeOf(error));
  }

  /**
   * Keeps a hot-plug file that is left out, with its reason cut to 16,384 characters: a reason can
   * be a device's own message, and the rack compares, logs, and prints the reason as it keeps it.
   *
   * @decision .agents/decisions/261212_044259-log-entry-bounds.md#where-messages-are-cut
   */
  #leaveOutFile(source: string, reason: string, code: string): void {
    this.#leftOut.set(source, { reason: cutMessage(reason), code });
  }

  /** Drops the groups of the hot-plug devices that crashed or bit while the rack started. */
  async #dropCrashedHotplug(): Promise<void> {
    for (const [name, error] of [...this.#startCrashes]) {
      this.#startCrashes.delete(name);
      const slot = this.#slots.get(name);
      if (slot !== undefined && !slot.removed) await this.#dropHotplugGroup(slot, error);
    }
  }

  /**
   * Ends a hot-plug instance that failed to power on while the rack starts, with the rest of its
   * group, and leaves their slots empty until the next reload. No fixed instance needs them.
   *
   * @decision .agents/decisions/261121_065823-hot-plug-directories.md#failures
   */
  async #dropHotplugGroup(failed: Slot, error: unknown): Promise<void> {
    const owners = this.#owners();
    const rootOf = (name: string) => {
      let root = name;
      for (let owner = owners.get(root); owner !== undefined; owner = owners.get(root))
        root = owner;
      return root;
    };
    const root = rootOf(failed.name);
    const group = [...this.#slots.values()].filter(
      (slot) => slot.hotplug && rootOf(slot.name) === root,
    );
    this.#leaveOut(this.#slots.get(root)?.source ?? failed.source, error);
    for (const slot of group) {
      slot.removed = true;
      const instance = slot.installed;
      slot.installed = null;
      if (instance !== null) await this.#end(instance, slot.name);
      this.#dropSlot(slot.name);
    }
  }

  /** The configuration of a planned instance: by its name, then by its model, then the spec's. */
  #configFor(instance: PlannedInstance, models: ReadonlyMap<string, ModelSource>): unknown {
    const { config } = this.#manifest.scan as ScanSpec;
    if (Object.hasOwn(config, instance.name)) return config[instance.name];
    if (Object.hasOwn(config, instance.model)) return config[instance.model];
    return models.get(instance.model)?.config;
  }

  /**
   * Builds and describes every device file the manifest names. Each file is described in its form,
   * which its specs and the chassis paths give it before any of its code loads. The scan fails with
   * the first description that fails, once every description of a `chassis` file has ended, so that
   * a failed start leaves no child process that reads a file running.
   *
   * @decision .agents/decisions/261211_025602-chassis-details.md#forms-in-a-scanned-rack
   * @decision .agents/decisions/261211_025602-chassis-details.md#what-a-chassis-path-covers
   */
  async #scanFiles(builds: Map<string, Promise<Firmware>>): Promise<ReadFile[]> {
    const scan = this.#manifest.scan as ScanSpec;
    const found: ScannedFile[] = [];
    for (const entry of scan.devices) {
      if (typeof entry === "string") {
        for (const source of await this.#deviceFiles(resolvePath(this.#baseDir, entry))) {
          found.push({ source, config: undefined, variant: undefined, given: undefined });
        }
      } else {
        const source = resolveSource(entry.source, this.#baseDir);
        found.push({ source, config: entry.config, variant: entry.name, given: entry.form });
      }
    }
    // Each file's form, before any of its code loads, so that specs at odds fail the scan here.
    const keys = await this.#fileKeys(found.map((item) => item.source));
    const files = found.map((item, i) => ({
      source: item.source,
      key: keys[i] as string,
      form: item.given,
    }));
    const forms = formsOf(files, scan.chassis);
    for (const { source } of found) {
      if (!builds.has(source)) builds.set(source, this.#build(source));
    }
    const readings = found.map(async (item, i) => {
      const form = forms[i] as Form;
      const firmware = await (builds.get(item.source) as Promise<Firmware>).catch(
        (error: unknown) => {
          throw this.#buildFailure(item.source, error);
        },
      );
      const { fru, config } = await this.#describeScanned(firmware, form, item, found).catch(
        (error: unknown) => {
          throw this.#outsideFailure(firmware, error);
        },
      );
      this.#noteOutside(item.source, firmware, fru, config, form);
      return { ...item, form, key: keys[i] as string, firmware, fru };
    });
    try {
      return await Promise.all(readings);
    } catch (error) {
      // A reading of a chassis file runs a child process, which a failed start must not leave
      // running, so the scan waits for each such reading to end. A sled reading's Worker ends with
      // its reading, and the scan doesn't wait for it, as before the chassis form.
      // @decision .agents/decisions/261210_082430-chassis-form.md#the-racks-life
      await Promise.allSettled(readings.filter((_, i) => forms[i] === "chassis"));
      throw error;
    }
  }

  /**
   * The key of each device file, the one that `rack compile` gives it, which the chassis paths
   * cover: under `bun`, from the real paths of the file and of the base directory, so that a
   * symbolic link counts where it leads, as `rack compile` keys a file; in an executable, the key
   * that it packaged the file under, by which it finds the file's firmware. A path whose real path
   * can't be read, such as a missing file's, is keyed as it is: its build fails, and the scan with
   * it.
   *
   * @decision .agents/decisions/261211_025602-chassis-details.md#what-a-chassis-path-covers
   */
  async #fileKeys(sources: readonly string[]): Promise<string[]> {
    const exe = this.#packaged;
    if (exe !== undefined) return sources.map((source) => keyOfSource(source, exe));
    const [base, ...paths] = await Promise.all([this.#baseDir, ...sources].map(realOf));
    return paths.map((path) => fileKey(path, base as string));
  }

  /**
   * Warns of each chassis path that covers no device file that the scan found, and that is no
   * hot-plug directory, lies in none, and holds none, whose files can come later: at the rack's
   * start, and at a reload for a path that covered a file at the scan before, or that the manifest
   * didn't have. The files that such a path was meant for run `sled`.
   *
   * @param keys The keys of the device files that the scan found: those that `devices` gives, and
   *   those of the hot-plug directories.
   * @decision .agents/decisions/261211_025602-chassis-details.md#a-chassis-path-that-covers-nothing
   */
  #noteChassisCover(keys: readonly string[]): void {
    const scan = this.#manifest.scan as ScanSpec;
    const before = new Map(this.#chassisCover);
    this.#chassisCover.clear();
    for (const path of scan.chassis) {
      const covers = keys.some((key) => coveringPath(key, [path]) !== undefined);
      this.#chassisCover.set(path, covers);
      if (covers || before.get(path) === false) continue;
      const spared = scan.hotplug.some(
        (dir) =>
          path === "." || path === dir || path.startsWith(`${dir}/`) || dir.startsWith(`${path}/`),
      );
      if (spared) continue;
      this.#log(
        "warn",
        `chassis path ${path} covers no device file that the rack found, so the devices meant for it run sled`,
        { path },
      );
    }
  }

  /**
   * Builds a device file, remembering the bundle so that it can be deleted once unused.
   *
   * In an executable, a device file that it packaged gives its packaged firmware, unless its
   * outside file is there, and didn't fail while the rack started; then the outside file is built
   * as the executable builds firmware. A file that the executable didn't package is built only
   * for a swap that names it.
   *
   * @param named Whether a swap names the file.
   * @throws Error with the build's messages, or when an executable didn't package the file.
   * @decision .agents/decisions/261120_011627-single-executables.md#devices-from-outside-files
   */
  async #build(source: string, named = false): Promise<Firmware> {
    const exe = this.#packaged;
    let packagedBuild: PackagedBuild | undefined;
    if (exe !== undefined) {
      const inside = this.#packagedFor(source);
      if (inside === undefined && !named) {
        throw new Error(`${source} is not packaged in this executable`);
      }
      if (inside !== undefined) {
        if (!this.#outsideCandidate(source)) return inside;
        if (!(await Bun.file(source).exists())) return inside;
      }
      packagedBuild = {
        appDir: this.#baseDir,
        carried: { root: exe.root, specifiers: exe.table.carried },
      };
    }
    const firmware = await buildBundle(source, this.#baseDir, packagedBuild);
    this.#built.set(firmware.path, firmware);
    this.#firmwares.set(firmware.hash, firmware);
    return firmware;
  }

  /** The packaged firmware of a device file, in an executable that packaged it. */
  #packagedFor(source: string): Firmware | undefined {
    const exe = this.#packaged;
    if (exe === undefined) return undefined;
    const known = this.#packagedFirmware.get(source);
    if (known !== undefined) return known;
    const entry = exe.table.devices[keyOfSource(source, exe)];
    if (entry === undefined) return undefined;
    const path = join(exe.root, ...entry.file.split("/"));
    const firmware: Firmware = {
      path,
      url: pathToFileURL(path).href,
      hash: entry.hash,
      source,
      packaged: true,
    };
    this.#packagedFirmware.set(source, firmware);
    this.#firmwares.set(firmware.hash, firmware);
    return firmware;
  }

  /**
   * Whether an outside file may give a device file's firmware: the executable packaged it, it
   * belongs to the app, and its outside file hasn't failed while the rack started.
   */
  #outsideCandidate(source: string): boolean {
    const exe = this.#packaged;
    if (exe === undefined || this.#packagedFor(source) === undefined) return false;
    return hasOutsideFile(keyOfSource(source, exe)) && !this.#fellBack.has(source);
  }

  /** Whether a firmware is an outside file's, in an executable. */
  #isOutside(firmware: Firmware): boolean {
    return firmware.packaged !== true && this.#outsideCandidate(firmware.source);
  }

  /** What a failed build of a device file fails the start with. */
  #buildFailure(source: string, error: unknown): RackError | OutsideFailure {
    if (!this.#outsideCandidate(source)) return new RackError("RACK_MANIFEST", messageOf(error));
    // As a swap of the file reports it.
    return new OutsideFailure(source, new RackError("RACK_SWAP_REJECTED", messageOf(error)), null);
  }

  /** Marks a failure of an outside file's firmware while the rack starts as that file's. */
  #outsideFailure(firmware: Firmware, error: unknown): unknown {
    if (error instanceof OutsideFailure || !this.#isOutside(firmware)) return error;
    return new OutsideFailure(firmware.source, asRackError(error), firmware.hash);
  }

  /**
   * Keeps what an outside file's firmware declared, and the form in which it was read, for a start
   * that fails to fit it.
   *
   * @decision .agents/decisions/261210_082430-chassis-form.md#declaring-the-form
   */
  #noteOutside(source: string, firmware: Firmware, fru: Fru, config: unknown, form: Form): void {
    if (this.#isOutside(firmware))
      this.#outsideFrus.set(source, { fru, config, hash: firmware.hash, form });
  }

  /** The device files in a directory that a scanned rack names: in an executable, those it packaged. */
  async #deviceFiles(dir: string): Promise<string[]> {
    const exe = this.#packaged;
    if (exe === undefined) return deviceFiles(dir);
    const keys = exe.table.scans[keyOfSource(dir, exe)];
    if (keys === undefined) {
      throw new RackError(
        "RACK_MANIFEST",
        `cannot scan ${dir}: the executable packaged no such directory`,
      );
    }
    return keys.map((key) => sourceOfKey(key, exe));
  }

  /**
   * Reads what the firmware of a file that a scan found declares. Needs that come from the
   * configuration come from the one of the model's shared instance, which the model's entry in
   * `config` gives before a spec does. A first reading tells the model, by which both name it, so
   * that reading may fail to compute the needs.
   *
   * @param item What `devices` gives the file; nothing for one of a hot-plug directory.
   * @param found Every file of `devices`, since a spec can give the configuration of a file that a
   *   directory holds.
   * @returns What it declares, and the configuration that its needs came from.
   * @decision .agents/decisions/261118_071513-http-panel-device.md#needs-from-configuration
   */
  async #describeScanned(
    firmware: Firmware,
    form: Form,
    item?: ScannedFile,
    found: readonly ScannedFile[] = [],
  ): Promise<{ fru: Fru; config: unknown }> {
    const first = await this.#describe(firmware, item?.config, form, true);
    if (!first.computedNeeds) return { fru: first, config: item?.config };
    const nameOf = (file: ScannedFile | undefined) => file?.variant ?? first.model;
    const name = nameOf(item);
    const spec = found.find(
      (file) => file.config !== undefined && file.source === item?.source && nameOf(file) === name,
    );
    const { config: configs } = this.#manifest.scan as ScanSpec;
    const config = Object.hasOwn(configs, name) ? configs[name] : spec?.config;
    return { fru: await this.#describe(firmware, config, form), config };
  }

  /**
   * Reads what a firmware declares, loading it once in a Worker that is ended after. While the
   * thread of an earlier such Worker of the firmware is stuck, it isn't loaded again.
   *
   * @param config The configuration that needs computed from the configuration come from.
   * @param partly Take what the firmware declares without its needs, and with why it has none,
   *   when they can't be computed from the configuration, instead of failing.
   * @decision .agents/decisions/261117_185131-ending-instances.md#inspecting-firmware
   * @decision .agents/decisions/261118_071513-http-panel-device.md#needs-from-configuration
   */
  async #describe(
    firmware: Firmware,
    config?: unknown,
    form: Form = "sled",
    partly = false,
  ): Promise<Fru> {
    // Firmware whose needs don't come from the configuration describes the same for any, in
    // either form.
    const plain = this.#described.get(firmware.hash);
    if (plain !== undefined && !plain.computedNeeds) return plain;
    const key = describedKey(firmware, config);
    const known = key === undefined ? undefined : this.#described.get(key);
    if (known !== undefined && (partly || known.needsError === undefined)) return known;
    const stuck = this.#stuckFirmware(firmware.hash);
    if (stuck !== undefined) {
      throw new RackError("RACK_MANIFEST", this.#stuckMessage(firmware.source, stuck));
    }
    this.#noteForm(form);
    const instance = new Instance(firmware, firmware.source, this, form);
    let Failure = RackError;
    try {
      const fru = await instance.describe(this.#hookTimeout, this.#baseDir, config);
      Failure = NeedsFailure;
      if (fru.needsError !== undefined && !partly) throw fromWireError(fru.needsError);
      const keep = fru.computedNeeds ? key : firmware.hash;
      if (keep !== undefined) this.#described.set(keep, fru);
      return fru;
    } catch (error) {
      // The device's message is cut before it is searched and joined, so that a long one isn't
      // copied whole into the error that wraps it, which keeps no other copy of it.
      // @decision .agents/decisions/261212_044259-log-entry-bounds.md#where-messages-are-cut
      const message = cutMessage(asRackError(error).message);
      const why = explainMissingPackage(message, firmware, this.#baseDir);
      throw new Failure("RACK_MANIFEST", `${namingFile(firmware.source, message)}${why}`);
    } finally {
      await this.#end(instance, undefined);
    }
  }

  /** Works out the plan from the models and the roots. */
  #computePlan(models: ReadonlyMap<string, ModelSource>): Plan {
    const scan = this.#manifest.scan as ScanSpec;
    const roots = [...scan.roots];
    const types = new Map<string, PlanType>();
    for (const [name, model] of models) types.set(name, model.type);
    return makePlan({ types, roots, use: scan.use, size: this.#manifest.size });
  }

  /**
   * Lets the plan file decide which plan runs: the file while it fits the graph, the computed
   * plan otherwise or without a file, as the `plan` start option says.
   *
   * @throws RackError `RACK_MANIFEST` when the file no longer fits and may not be rewritten.
   */
  async #choosePlan(computed: Plan): Promise<{ plan: Plan; write: boolean }> {
    if (this.#planMode === false) return { plan: computed, write: false };
    const path = this.#planPath();
    const name = basename(path);
    // An executable follows the plan file it packaged, and writes none.
    // @decision .agents/decisions/261120_011627-single-executables.md#running-an-executable
    const writable = this.#packaged === undefined;
    const file = Bun.file(path);
    const text = !writable
      ? this.#packaged?.table.plans[name]
      : (await file.exists())
        ? await file.text()
        : undefined;
    if (text === undefined) return { plan: computed, write: writable };
    const fit = fitPlan(parsePlan(text, name), computed, this.#manifest.size);
    if (fit.fits && fit.sameOrder) return { plan: fit.plan, write: false };
    if (this.#planMode === "update") {
      const differences = fit.fits ? ["the priorities give another order"] : fit.differences;
      this.#log("info", `${name} changed`, { differences });
      return { plan: computed, write: writable };
    }
    if (fit.fits) {
      this.#log("info", `${name} keeps its order; rack plan --write applies the priorities`);
      return { plan: fit.plan, write: false };
    }
    throw new RackError(
      "RACK_MANIFEST",
      `${name} no longer fits the devices: ${fit.differences.join("; ")}; run rack plan --write or rack dev to rewrite it`,
    );
  }

  #planPath(): string {
    return join(this.#baseDir, `${this.#manifest.name}.plan`);
  }

  /**
   * Writes the plan file, unless it already holds the text: the watcher of `rack dev` counts every
   * write as a change, so a reload that wrote the same plan again would set off another reload,
   * without end.
   */
  async #writePlanFile(text: string): Promise<void> {
    const path = this.#planPath();
    // A file that is missing, or that can't be read, is written anew.
    const current = await Bun.file(path)
      .text()
      .catch(() => undefined);
    if (current !== text) await writeWhole(path, text);
  }

  /** Rejects management operations that would change a scanned rack outside its plan. */
  #requireHandPlaced(): void {
    if (this.#manifest.scan !== undefined) {
      throw new RackError(
        "RACK_SWAP_REJECTED",
        `rack ${this.#manifest.name} is scanned: its instances come and go with its plan; change the device files or the manifest and reload`,
      );
    }
  }

  #throwStartFault(): void {
    const fault = this.#startFault;
    if (fault === undefined) return;
    const firmware = this.#startFaultFirmware;
    throw firmware === undefined ? fault : this.#outsideFailure(firmware, fault);
  }

  /**
   * Powers off and ends what a start has started.
   *
   * @param anew The rack starts anew after.
   */
  async #abortStart(anew = false): Promise<void> {
    this.#phase = "stopping";
    await this.#control?.close().catch(() => undefined);
    this.#control = undefined;
    for (const slot of this.#ordered().reverse()) {
      const instance = slot.installed;
      slot.installed = null;
      slot.removed = true;
      if (instance === null || instance.dead) continue;
      const answered = !instance.active || (await this.#bestEffort(instance, "deactivate"));
      if (answered && instance.poweredOn) await this.#bestEffort(instance, "powerOff");
    }
    await this.#endAll(anew);
    this.#slots.clear();
    this.#guards.clear();
    this.#phase = "stopped";
  }

  async #stop(): Promise<void> {
    if (this.#phase !== "running") return;
    this.#phase = "stopping";
    this.#changed();
    await this.#control?.close().catch(() => undefined);
    this.#control = undefined;
    // Top down: upper devices finish their work while the devices below still serve them.
    // @decision .agents/decisions/261112_035942-rack-architecture.md#gravity-rule
    for (const slot of this.#ordered().reverse()) {
      const instance = slot.installed;
      if (instance !== null) {
        const wasAlive = !instance.dead;
        await this.#powerDown(instance, [], false, true);
        // Terminated now, in order; the wait for the threads comes once, for all of them.
        void this.#end(instance, slot.name);
        if (wasAlive) this.#poweredOff(instance);
      }
      slot.installed = null;
      slot.removed = true;
    }
    await this.#endAll();
    this.#slots.clear();
    this.#ports.clear();
    this.#guards.clear();
    this.#phase = "stopped";
    this.#log("info", `rack ${this.#manifest.name} stopped`);
  }

  /**
   * Ends every instance left, and waits for every thread being ended, together: a stuck thread
   * delays a stop by one `hookTimeout` at most. The rack forgets its stuck threads after.
   *
   * @param anew The rack starts anew after, so those stay known that keep firmware from loading
   *   again, and none that keeps a device from starting from its packaged firmware.
   * @decision .agents/decisions/261117_185131-ending-instances.md#ending-an-instance
   */
  async #endAll(anew = false): Promise<void> {
    for (const instance of [...this.#instances]) void this.#end(instance, instance.slot);
    await Promise.all([...this.#ending.values()].map((ending) => ending.done));
    for (const [instance, { device }] of this.#stuck) {
      if (!anew || device !== undefined) this.#stuck.delete(instance);
    }
  }

  // ---- Assembly ----

  #assemble(entries: Booted[]): void {
    for (const entry of entries) {
      const { name } = entry.instance.fru as Fru;
      checkDeviceName(name);
      if (this.#slots.has(name)) {
        throw new RackError("RACK_MANIFEST", `two devices are named ${name}; set name in slot()`);
      }
      this.#slots.set(name, newSlot(entry));
      if (entry.packaged !== undefined) this.#packagedRuns.set(name, entry.packaged);
    }
    this.#checkLayout(this.#layout());
    for (const slot of this.#ordered()) {
      slot.wiring = this.#wire(slot);
      (slot.installed as Instance).wiring = slot.wiring;
    }
    const shared = this.#ownershipProblem();
    if (shared !== undefined) throw new RackError("RACK_MANIFEST", shared);
    for (const [consumer] of this.#patch) {
      const { device, port: need } = parseAddress(consumer);
      if (this.#slots.get(device)?.fru.needs[need] === undefined) {
        throw new RackError(
          "RACK_MANIFEST",
          `patch ${consumer}: no device ${device} with need ${need}`,
        );
      }
    }
  }

  #checkLayout(layout: Layout[], size: number = this.#manifest.size): void {
    const sorted = [...layout].sort((a, b) => a.u - b.u);
    for (const [index, item] of sorted.entries()) {
      const top = item.u + item.height - 1;
      if (top > size) {
        throw new RackError(
          "RACK_MANIFEST",
          `${item.name} at U${item.u} with height ${item.height} exceeds the ${size}U rack`,
        );
      }
      const below = sorted[index - 1];
      if (below !== undefined && below.u + below.height > item.u) {
        throw new RackError(
          "RACK_MANIFEST",
          `${item.name} at U${item.u} overlaps ${below.name} at U${below.u}-U${below.u + below.height - 1}`,
        );
      }
    }
  }

  /** Checks that a device fits at its slot, beside the others as the change that runs has them. */
  #checkPlace(device: Layout): void {
    const { name, u, height } = device;
    const beside = this.#layout().filter(
      (other) => other.name !== name && other.u < u + height && u < other.u + other.height,
    );
    this.#checkLayout([...beside, device], this.#room());
  }

  /**
   * Wires the needs of a device. Needs that keep a compatible wire keep it; the rest follow a
   * patch, or the only port with the same connector among the devices below. A swap and a restart
   * keep the wire too that a need has while nothing gives what its patch names, since a change
   * failed in part, or a device fell back; a reload reports that.
   *
   * @param frus What the devices that start together with it give.
   * @param running What the device runs, when it stays wired as that is: when a restart reloads it,
   *   and at a rollback. The patches of the last change can be for firmware that failed or fell
   *   back, so the wires that run come before them, and a need that runs without a provider stays
   *   without. Only a need whose firmware names another port, by `patched()`, is wired anew.
   * @throws RackError `RACK_MANIFEST` when a need cannot be wired.
   */
  #wire(
    { name, u, fru, config, wiring: previous }: Wirable,
    frus: ReadonlyMap<string, Fru> = new Map(),
    running?: Fru,
  ): Map<string, Wire> {
    // The FRU a provider will have: a group replacement wires against the new ones, and a reload
    // against those of the devices that it is still to replace, so that no need gets a port that goes.
    const fruOf = (slot: Slot) => frus.get(slot.name) ?? this.#comingFru(slot.name) ?? slot.fru;
    const wiring = new Map<string, Wire>();
    for (const [need, info] of Object.entries(fru.needs)) {
      const where = `${name}.${need} (${info.id})`;
      // An every need reaches what #everyOf finds, and no patch picks for it.
      // @decision .agents/decisions/261121_065823-hot-plug-directories.md#every-needs
      if (info.every) {
        if (this.#patch.some(([consumer]) => consumer === `${name}.${need}`)) {
          throw new RackError(
            "RACK_MANIFEST",
            `patch ${where}: ${name}.${need} is an every need, which reaches every provider below`,
          );
        }
        continue;
      }
      // A patch decides first: when a plan or a manifest changes, its wiring wins. A need that
      // patched() wires carries a patch of its own, which a patch of the manifest overrides.
      // @decision .agents/decisions/261118_071513-http-panel-device.md#needs-from-configuration
      const patch = this.#patchFor(name, need, info, config);
      const had = previous.get(need);
      const ran = running?.needs[need];
      const stays = ran !== undefined && ran.patched === info.patched;
      if (stays && had === undefined) continue;
      const named = patch && wireTo(patch[1]);
      const lost =
        this.#coming === undefined &&
        (info.patched === undefined || this.#entryFor(name, need)) &&
        named !== undefined &&
        !(this.#runs(named.provider) && this.#givenBelow(u, named, info, fruOf));
      const kept =
        stays || lost || patch === undefined || patch[1] === addressOf(had) ? had : undefined;
      const keptSlot = kept && this.#slots.get(kept.provider);
      const keptPort =
        kept &&
        keptSlot &&
        !keptSlot.removed &&
        !this.#turnedOver(name, u, keptSlot) &&
        fruOf(keptSlot).provides[kept.port];
      if (kept !== undefined && keptPort && keptPort.id === info.id && covers(keptPort, info)) {
        wiring.set(need, kept);
        continue;
      }
      if (patch !== undefined) {
        const target = parseAddress(patch[1]);
        const provider = this.#slots.get(target.device);
        if (provider === undefined || provider.removed) {
          throw new RackError(
            "RACK_MANIFEST",
            `patch ${where} -> ${patch[1]}: no device ${target.device}`,
          );
        }
        // @decision .agents/decisions/261112_035942-rack-architecture.md#gravity-rule
        if (provider.u >= u) {
          throw new RackError(
            "RACK_MANIFEST",
            `patch ${where} -> ${patch[1]} breaks the gravity rule: U${provider.u} is not below U${u}`,
          );
        }
        const port = fruOf(provider).provides[target.port];
        if (port === undefined || port.id !== info.id) {
          throw new RackError(
            "RACK_MANIFEST",
            `patch ${where} -> ${patch[1]}: not a ${info.id} port`,
          );
        }
        requireCover(where, patch[1], port, info);
        wiring.set(need, { provider: provider.name, port: target.port });
        continue;
      }
      const candidates: { slot: Slot; port: string; info: ConnectorInfo }[] = [];
      let above: string | undefined;
      // The plan of a scanned rack patches each need but one that a swap or a restart adds, which
      // reaches no hot-plug device either: every needs alone do.
      // @decision .agents/decisions/261121_065823-hot-plug-directories.md#hot-plug-directories
      const copies = this.#owners();
      for (const slot of this.#slots.values()) {
        if (slot.removed || slot.name === name) continue;
        if (slot.hotplug && !copies.has(slot.name)) continue;
        for (const [port, portInfo] of Object.entries(fruOf(slot).provides)) {
          if (portInfo.id !== info.id) continue;
          if (slot.u < u) candidates.push({ slot, port, info: portInfo });
          else above ??= `${slot.name}.${port}`;
        }
      }
      const [only, ...others] = candidates;
      if (only === undefined) {
        const hint = above === undefined ? "" : `; ${above} is above it (gravity rule)`;
        throw new RackError("RACK_MANIFEST", `${where}: no device below U${u} provides it${hint}`);
      }
      if (others.length > 0) {
        const list = candidates.map((c) => `${c.slot.name}.${c.port}`).join(", ");
        throw new RackError("RACK_MANIFEST", `${where} is ambiguous: ${list}; add a patch`);
      }
      requireCover(where, `${only.slot.name}.${only.port}`, only.info, info);
      wiring.set(need, { provider: only.slot.name, port: only.port });
    }
    return wiring;
  }

  /** Whether a device below a slot gives a need the port of a wire. */
  #givenBelow(u: number, { provider, port }: Wire, info: NeedInfo, fruOf: (slot: Slot) => Fru) {
    const slot = this.#slots.get(provider);
    return (
      slot !== undefined && !slot.removed && slot.u < u && fits(fruOf(slot).provides[port], info)
    );
  }

  /**
   * The patch that decides a need: the manifest's or the plan's, or the need's own. The plan wires
   * a need whose port the configuration names for the manifest's configuration, so with another
   * one the need's own comes first, unless the manifest wires the need itself.
   *
   * @param config The configuration with which the device runs, or is to start.
   * @decision .agents/decisions/261223_052414-configurations-that-ran.md#which-configuration-a-new-instance-gets
   */
  #patchFor(
    name: string,
    need: string,
    info: NeedInfo,
    config: unknown,
  ): readonly [need: string, port: string] | undefined {
    const address = `${name}.${need}`;
    const own = info.patched === undefined ? undefined : ([address, info.patched] as const);
    if (own !== undefined && !this.#entryFor(name, need)) {
      const slot = this.#slots.get(name);
      if (slot !== undefined && !sameConfig(config, slot.declared.config)) return own;
    }
    return this.#patch.find(([consumer]) => consumer === address) ?? own;
  }

  /**
   * Whether the manifest wires a need itself, by a patch or a `use` entry for it, which comes
   * before the port that the device's configuration names by `patched()`.
   *
   * @decision .agents/decisions/261118_071513-http-panel-device.md#needs-from-configuration
   */
  #entryFor(name: string, need: string): boolean {
    const { scan, patch } = this.#manifest;
    if (scan === undefined) return patch.some(([consumer]) => consumer === `${name}.${need}`);
    // The plan's name of the model, which a spec in `devices` can give, and not the firmware's.
    const model = this.#plan?.instances.find((instance) => instance.name === name)?.model;
    return model !== undefined && Object.hasOwn(scan.use, `${model}.${need}`);
  }

  /**
   * The port that a device's configuration names for a need, by `patched()`, unless the manifest
   * wires the need itself. Another device with the same connector isn't the one that it means.
   */
  #namedFor(name: string, need: string, info: NeedInfo): string | undefined {
    return this.#entryFor(name, need) ? undefined : info.patched;
  }

  /**
   * Whether the change of the layout that runs now puts a provider above a device that it was
   * below. The start refuses such an order, and so does the change, which only an edited manifest
   * of a rack placed by hand can ask for.
   *
   * @decision .agents/decisions/261223_010700-where-devices-sit.md#wires
   */
  #turnedOver(name: string, u: number, provider: Slot): boolean {
    const before = this.#slots.get(name)?.was ?? u;
    return provider.u >= u && (provider.was ?? provider.u) < before;
  }

  /**
   * What the every needs of an instance reach: the devices below its slot that provide the
   * connector on one port, which covers the need, apart from copies that serve an `own` need
   * and devices that are being unplugged. While the steps of a change run, that is also the devices
   * that were below it before: those that leave serve until the unplugs begin, and the others can
   * end there again, as when a replacement fails.
   *
   * @decision .agents/decisions/261121_065823-hot-plug-directories.md#every-needs
   * @decision .agents/decisions/261226_001038-events-across-swaps.md#what-a-subscriber-gets
   */
  #everyOf(instance: Pick<Instance, "fru" | "slot">): EveryWiring {
    const wires = new Map<string, Wire>();
    const members = new Map<string, MemberInfo[]>();
    const fru = instance.fru;
    const slot = this.#slots.get(instance.slot);
    if (fru === undefined || slot === undefined) return { wires, members };
    let copies: Map<string, string> | undefined;
    for (const [need, info] of Object.entries(fru.needs)) {
      if (!info.every) continue;
      copies ??= this.#owners();
      const reached: Slot[] = [];
      for (const other of this.#slots.values()) {
        if (other === slot || copies.has(other.name)) continue;
        if ((other.removed || other.u >= slot.u) && !wasBelow(other, slot)) continue;
        const [only, ...more] = portsFor(other.fru, info);
        if (only === undefined) continue;
        if (more.length > 0) {
          this.#warnOnce(
            `every:${slot.name}.${need}:${other.name}`,
            `${slot.name}.${need} doesn't reach ${other.name}, which provides ${info.id} on several ports`,
          );
          continue;
        }
        reached.push(other);
        wires.set(`${need}:${other.name}`, { provider: other.name, port: only });
      }
      // While the steps of a change run, they keep the order that they had, too.
      reached.sort((a, b) => (a.was ?? a.u) - (b.was ?? b.u));
      members.set(
        need,
        reached.map((other) => ({
          name: other.name,
          model: other.model,
          firmware: other.firmware.hash,
          hotplug: other.hotplug,
        })),
      );
    }
    return { wires, members };
  }

  /** Brings the every needs of every installed instance up to date with the rack. */
  async #syncEvery(): Promise<void> {
    const work: Promise<void>[] = [];
    for (const slot of this.#slots.values()) {
      const instance = slot.installed;
      if (slot.removed || instance === null || instance.dead) continue;
      if (!Object.values(instance.fru?.needs ?? {}).some((info) => info.every)) continue;
      work.push(this.#backplane.syncEvery(instance));
    }
    await Promise.all(work);
  }

  /**
   * Warns once for the start of the rack, at its first `chassis` child, when the rack runs as
   * process 1, such as a container's first process without an init: it receives the processes of
   * the groups that it kills, which Bun doesn't reap, so each stays a zombie until the rack ends.
   *
   * @decision .agents/decisions/261210_142909-chassis-processes.md#the-racks-life
   * @decision .agents/decisions/261211_025602-chassis-details.md#the-log
   */
  #noteForm(form: Form): void {
    if (form !== "chassis" || this.#warnedProcessOne || processId() !== 1) return;
    this.#warnedProcessOne = true;
    this.#log(
      "warn",
      "the rack runs as process 1, so the processes of chassis devices that it ends stay zombies until it ends; run it under an init, such as docker run --init",
    );
  }

  /** Logs a warning once per key, for the life of the rack. */
  #warnOnce(key: string, message: string): void {
    if (this.#warned.has(key)) return;
    this.#warned.add(key);
    this.#log("warn", message);
  }

  /**
   * Checks that new instances which start together fit each other, and the devices around them as
   * these are now: that each of their wires leads to a port that serves its need, and none from the
   * provider that served its device to one that is down, that they break no rule of `own` needs, and
   * that they still provide every port that the others use. One of those can go down while the
   * instances start, or fall back, to firmware with other needs and ports, so the check comes before
   * the start, and again right before each switch.
   *
   * @throws RackError `RACK_SWAP_REJECTED` otherwise.
   * @decision .agents/decisions/261112_035943-hot-swap.md#the-swap-sequence
   * @decision .agents/decisions/261223_033214-contracts-that-move-between-devices.md#the-rest
   */
  #checkFit(neos: readonly Wired[]): void {
    const frus = new Map(neos.map((neo) => [neo.name, neo.fru]));
    for (const { name, fru, wiring, served } of neos) {
      for (const [need, { provider, port }] of wiring) {
        const before = served?.get(need)?.provider ?? provider;
        if (before !== provider && !frus.has(provider) && !this.#runs(provider)) {
          throw cantTurn(name, need, { provider, port });
        }
        const info = fru.needs[need];
        const given = frus.get(provider) ?? this.#slots.get(provider)?.fru;
        if (fits(given?.provides[port], info)) continue;
        throw new RackError(
          "RACK_SWAP_REJECTED",
          `${name}.${need} needs ${info?.id}, which ${provider}.${port} does not provide now`,
        );
      }
    }
    this.#checkOwned(neos);
    for (const consumer of this.#slots.values()) {
      if (consumer.removed || frus.has(consumer.name)) continue;
      for (const { need, info, provider, port } of this.#used(consumer)) {
        const fru = frus.get(provider);
        if (fru === undefined || fits(fru.provides[port], info)) continue;
        const why = misfit(`${consumer.name}.${need}`, provider, port, fru.provides[port], info);
        throw new RackError("RACK_SWAP_REJECTED", why);
      }
    }
  }

  /**
   * The ports that a device uses, each by one of its needs. A wire to a port that went as the
   * port's device fell back is no use, and holds back nothing of that device.
   *
   * @param group Devices that count as they are about to run, by name.
   * @decision .agents/decisions/261223_033214-contracts-that-move-between-devices.md#what-falls-back-together
   */
  #used(device: Wired, group: ReadonlyMap<string, Wired> = new Map()): Use[] {
    return usesOf(group.get(device.name) ?? device).filter(({ info, provider, port }) =>
      fits((group.get(provider) ?? this.#slots.get(provider))?.fru.provides[port], info),
    );
  }

  /** Names the needs that use a device. */
  #usersOf(name: string): string[] {
    const users: string[] = [];
    for (const consumer of this.#slots.values()) {
      if (consumer.name === name || consumer.removed) continue;
      for (const { need, provider } of this.#used(consumer)) {
        if (provider === name) users.push(`${consumer.name}.${need}`);
      }
    }
    return users;
  }

  /**
   * Names an `own` need whose provider is also wired to another need, if there is one. For a
   * change, one that the rack runs with already doesn't count, as after a change that it took in
   * part, whose `own` need's device stays: it refuses nothing, so that a later change can end it.
   *
   * @param changes The devices whose wiring is about to change together, with their new FRUs and
   *   wiring.
   * @decision .agents/decisions/261116_233919-automatic-assembly.md#shared-and-own-needs
   * @decision .agents/decisions/261223_010700-where-devices-sit.md#during-a-change
   */
  #ownershipProblem(changes?: readonly Wired[]): string | undefined {
    const known = changes === undefined ? undefined : this.#ownedAndUsed();
    for (const [owned, users] of this.#ownedAndUsed(changes)) {
      const added = users.filter((user) => !known?.get(owned)?.includes(user));
      if (added.length > 0) {
        return `${owned}, but ${added.join(", ")} ${added.length === 1 ? "is" : "are"} wired to it too`;
      }
    }
    return undefined;
  }

  /** @throws RackError `RACK_SWAP_REJECTED` when these changes would share an `own` need's device. */
  #checkOwned(changes: readonly Wired[]): void {
    const shared = this.#ownershipProblem(changes);
    if (shared !== undefined) throw new RackError("RACK_SWAP_REJECTED", shared);
  }

  /** Each `own` need with its provider, as `x.b owns x-b`, and the other needs wired to that. */
  #ownedAndUsed(changes: readonly Wired[] = []): Map<string, string[]> {
    const users = new Map<string, string[]>();
    const owners: [owner: string, provider: string][] = [];
    const consider = (name: string, uses: readonly Use[]) => {
      for (const { need, info, provider } of uses) {
        const user = `${name}.${need}`;
        users.set(provider, [...(users.get(provider) ?? []), user]);
        if (info.own) owners.push([user, provider]);
      }
    };
    const changed = new Set(changes.map((change) => change.name));
    for (const slot of this.#slots.values()) {
      if (!slot.removed && !changed.has(slot.name)) consider(slot.name, this.#used(slot));
    }
    for (const change of changes) consider(change.name, usesOf(change));
    return new Map(
      owners.map(([owner, provider]) => [
        `${owner} owns ${provider}`,
        (users.get(provider) ?? []).filter((user) => user !== owner),
      ]),
    );
  }

  /**
   * Maps each device that serves an `own` need, and each copy that the plan made for one, to the
   * instance whose need that is.
   */
  #owners(): Map<string, string> {
    const owners = new Map<string, string>();
    for (const slot of this.#slots.values()) {
      // One that a change leaves out keeps its own for as long as every needs reach it.
      if (slot.removed && slot.was === undefined) continue;
      if (slot.owner !== undefined) owners.set(slot.name, slot.owner);
      for (const { info, provider } of this.#used(slot)) {
        if (info.own) owners.set(provider, slot.name);
      }
    }
    return owners;
  }

  // ---- Management operations ----

  /**
   * Runs a management operation in the queue, as an update with a cause for the history, and
   * deletes the bundles that nothing uses any more once it ends.
   */
  #operate<T>(cause: UpdateCause, operation: () => Promise<T>): Promise<T> {
    return this.#serialize(async () => {
      try {
        return await updates.run({ cause, started: Date.now() }, operation);
      } finally {
        await this.#settle();
        await this.#collectGarbage();
      }
    });
  }

  /** Runs management operations one at a time, in call order. */
  #serialize<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.#operations.then(operation);
    this.#operations = run.catch(() => undefined);
    return run;
  }

  /**
   * Has a device's installed instance crash or hang on purpose, once the checks pass.
   *
   * @decision .agents/decisions/261119_205416-injected-faults.md#who-may-inject
   */
  async #injectFault(name: string, kind: InjectedFault): Promise<void> {
    this.#requireRunning();
    const slot = this.#slots.get(name);
    if (slot === undefined || slot.removed) {
      throw new RackError("RACK_NO_ROUTE", `no device named ${name}`);
    }
    if (!this.#faultInjection) {
      throw new RackError(
        "RACK_SWAP_REJECTED",
        `${name}: this rack doesn't inject faults; start it with faultInjection: true`,
      );
    }
    if (kind !== "crash" && kind !== "hang") {
      throw new RackError("RACK_INVALID_INPUT", `${name}: no fault "${String(kind)}" to inject`);
    }
    if (kind === "hang" && this.#watchdog === 0) {
      throw new RackError(
        "RACK_SWAP_REJECTED",
        `${name}: watchdogs are off, so nothing would end an injected hang`,
      );
    }
    const instance = slot.installed;
    if (instance === null || instance.dead) {
      throw new RackError("RACK_LINK_DOWN", `${name} has no installed instance`);
    }
    this.#log("warn", `${name}: injecting a ${kind}`);
    await instance.injectFault(kind, this.#hookTimeout);
  }

  #requireRunning(): void {
    if (this.#phase !== "running") {
      throw new RackError("RACK_SWAP_REJECTED", "the rack is not running");
    }
  }

  async #reload(manifest?: RackManifest, hotplugOnly = false): Promise<ReloadResult[]> {
    this.#requireRunning();
    const before = this.#manifest;
    if (manifest !== undefined) this.#adopt(manifest);
    const builds = new Map<string, Promise<Firmware>>();
    let change: Change | undefined;
    try {
      if (this.#manifest.scan !== undefined) {
        change = await this.#beginChange(await this.#replan(builds, hotplugOnly), builds);
      } else if (manifest !== undefined) {
        change = await this.#beginChange(await this.#targetOf(manifest, builds), builds);
      }
    } catch (error) {
      // Refused before its first step, so the rack keeps the manifest that it runs.
      this.#manifest = before;
      throw error;
    }
    const slots = this.#ordered();
    for (const slot of slots) {
      const source = fileFor(slot, change);
      if (!keeps(slot, change) && !builds.has(source)) builds.set(source, this.#build(source));
    }
    await Promise.allSettled(builds.values());
    const results: ReloadResult[] = [];
    const done = new Set<string>();
    this.#coming = new Map();
    try {
      let waiting: Step[] = [
        ...(change?.arriving ?? []).map(([name, next]) => ({
          plugs: true,
          go: (how: Going) => this.#plugArriving(change as Change, name, next, builds, how),
        })),
        ...slots.map((slot) => ({
          plugs: false,
          go: (how: Going) => this.#replaceChanged(slot, builds, change, done, how),
        })),
      ];
      // What can't go on yet waits for what goes first. Once nothing goes on alone, the lowest
      // replacement that can go together with others does. Once none can, the lowest one, or else
      // the lowest plug, is tried for good. Each of them can let others go on.
      while (waiting.length > 0) {
        await this.#readComing(slots, builds, change, done);
        const still: Step[] = [];
        for (const step of waiting) {
          const ended = await step.go("alone");
          if (ended === undefined) still.push(step);
          else results.push(...ended);
        }
        if (still.length === waiting.length) {
          const ordered = [
            ...still.filter((step) => !step.plugs),
            ...still.filter((step) => step.plugs),
          ];
          const tries = (["together", "for good"] as const).flatMap((how) =>
            ordered.map((step) => ({ step, how })),
          );
          for (const { step, how } of tries) {
            const ended = await step.go(how);
            if (ended === undefined) continue;
            still.splice(still.indexOf(step), 1);
            results.push(...ended);
            break;
          }
        }
        waiting = still;
      }
      if (change !== undefined) results.push(...(await this.#finishChange(change, done, results)));
    } finally {
      this.#coming = undefined;
      this.#changed();
    }
    await this.#logLeftOut();
    return results;
  }

  /**
   * Reads what each device that a reload is still to replace gives and needs with its new
   * firmware: again for one that fell back meanwhile, and only once for one that can't be read.
   *
   * @param done The devices whose replacement has ended.
   */
  async #readComing(
    slots: readonly Slot[],
    builds: Map<string, Promise<Firmware>>,
    change: Change | undefined,
    done: ReadonlySet<string>,
  ): Promise<void> {
    for (const slot of slots) {
      if (slot.removed || done.has(slot.name) || this.#coming?.has(slot.name)) continue;
      const member = await this.#changedTo(slot, builds, change).catch(() => undefined);
      if (member === undefined) continue;
      const read = this.#describeForSwap(member.firmware, member.config, member.form);
      const coming = await read.then(
        (fru) => ({ fru, member }),
        (error: unknown) => asRackError(error),
      );
      this.#coming?.set(slot.name, coming);
    }
  }

  /** What a device gives and needs once the reload that runs has replaced it, when that is ahead. */
  #comingFru(name: string): Fru | undefined {
    const coming = this.#coming?.get(name);
    return coming instanceof RackError ? undefined : coming?.fru;
  }

  /**
   * What a reload replaces a device with now, or nothing when its firmware, its configuration, and
   * its form stay.
   *
   * @throws when its file doesn't build.
   */
  async #changedTo(
    slot: Slot,
    builds: Map<string, Promise<Firmware>>,
    change: Change | undefined,
  ): Promise<Member | undefined> {
    if (keeps(slot, change)) return undefined;
    const source = fileFor(slot, change);
    // Without a manifest to compare it with, a device that fell back during the reload may run
    // another file, which is built now.
    let build = builds.get(source);
    if (build === undefined) {
      build = this.#build(source);
      builds.set(source, build);
    }
    const firmware = await build;
    const { forced, compared } = change ?? {};
    const changed = forced?.has(slot.name) || (compared?.has(slot.name) && differs(slot));
    if (firmware.hash === slot.firmware.hash && !changed) return undefined;
    const form = await this.#formFor(slot, firmware);
    return { slot, firmware, source, form, config: nextConfig(slot, source) };
  }

  /**
   * Replaces a device whose firmware, configuration, or form a reload changes, and reports the
   * outcome: nothing for one that keeps them, or that went along with another.
   *
   * @param how Whether it may take others along, and whether it can wait.
   * @returns `undefined` when it can't go on yet.
   */
  async #replaceChanged(
    slot: Slot,
    builds: Map<string, Promise<Firmware>>,
    change: Change | undefined,
    done: Set<string>,
    how: Going,
  ): Promise<ReloadResult[] | undefined> {
    if (slot.removed || this.#phase !== "running" || done.has(slot.name)) return [];
    const from = slot.installed?.firmware.hash ?? null;
    let next: Member | undefined;
    try {
      next = await this.#changedTo(slot, builds, change);
    } catch (error) {
      if (slot.installed !== null && !slot.busy) slot.state = "degraded";
      const failure = new RackError("RACK_SWAP_REJECTED", messageOf(error));
      this.#swapFailed(slot.name, "swap", from, null, failure, slot);
      return [{ device: slot.name, from, to: null, mode: "hot", error: freshError(failure) }];
    }
    if (next === undefined) return [];
    return (await this.#replace(slot, next.firmware, next.source, builds, done, how))?.results;
  }

  /**
   * Scans a running scanned rack again and picks the plan it should run now: the computed one,
   * or under `rack start` the plan file, which must fit the devices.
   *
   * @returns The layout to move to, with the models of the scan unless it scanned the hot-plug
   *   directories alone.
   * @throws RackError `RACK_SWAP_REJECTED` when the plan file no longer fits the devices.
   * @decision .agents/decisions/261116_233956-cold-swaps-and-restarts.md#applying-a-changed-plan
   */
  async #replan(builds: Map<string, Promise<Firmware>>, hotplugOnly = false): Promise<Target> {
    if (hotplugOnly && this.#fixedModels !== undefined && this.#plan !== undefined) {
      // The fixed instances keep their plan, and the firmware and the form that they run, whatever
      // their files, which the copies of fixed models that the reload plugs get too. A hot-plug
      // file that a fixed instance runs too is built anew, as any other.
      // @decision .agents/decisions/261121_065823-hot-plug-directories.md#when-changes-apply
      const running = new Map<string, Slot>();
      for (const slot of this.#slots.values()) {
        if (!slot.hotplug && !slot.removed && !running.has(slot.source))
          running.set(slot.source, slot);
      }
      // What runs decides, which can be other firmware than the files', with other needs.
      const plan = this.#runningPlan(this.#plan);
      const models = this.#runningModels(plan, this.#fixedModels);
      const target = await this.#targetWithHotplug(plan, models, builds, this.#room());
      // They keep their file, which the models of the last full scan may give otherwise, as after
      // a rollback to the firmware of a file that the scan no longer finds, and so do the copies
      // of fixed models that hot-plug devices own, which keep their firmware too.
      // @decision .agents/decisions/261121_065823-hot-plug-directories.md#when-changes-apply
      for (const [name, device] of target.devices) {
        if (device.hotplugSource === device.source) continue;
        const slot = this.#slots.get(name);
        if (slot !== undefined && !slot.removed) device.source = slot.source;
      }
      return { ...target, running };
    }
    const models = modelsOf(await this.#scanFiles(builds));
    const computed = this.#computePlan(models);
    let next = computed;
    if (this.#planMode === true) {
      // rack start follows the plan file, so a new layout runs once the file records it.
      // @decision .agents/decisions/261116_233919-automatic-assembly.md#plan-file
      const path = this.#planPath();
      const file = Bun.file(path);
      if (await file.exists()) {
        const fit = fitPlan(
          parsePlan(await file.text(), basename(path)),
          computed,
          this.#manifest.size,
        );
        if (!fit.fits) {
          throw new RackError(
            "RACK_SWAP_REJECTED",
            `${basename(path)} no longer fits the devices: ${fit.differences.join("; ")}; run rack plan --write to apply the new plan`,
          );
        }
        next = fit.plan;
      }
    }
    return { ...(await this.#targetWithHotplug(next, models, builds)), models };
  }

  /** The layout of a fixed plan with the hot-plug devices placed around it. */
  async #targetWithHotplug(
    plan: Plan,
    models: ReadonlyMap<string, ModelSource>,
    builds: Map<string, Promise<Firmware>>,
    size?: number,
  ): Promise<Target> {
    const layout = await this.#withHotplug(plan, models, builds, size);
    const groups = groupsOf(layout.instances);
    const devices = new Map<string, TargetDevice>();
    for (const instance of layout.instances) {
      const { source, form } = layout.models.get(instance.model) as ModelSource;
      const device: TargetDevice = {
        u: instance.u,
        source,
        config: this.#configFor(instance, layout.models),
        form,
        owner: instance.owner,
      };
      const group = groups.get(instance.name);
      if (group !== undefined) {
        const root = layout.instances.find((other) => other.name === group) as RunningInstance;
        device.hotplug = true;
        device.hotplugSource = (layout.models.get(root.model) as ModelSource).source;
      }
      devices.set(instance.name, device);
    }
    return { devices, patch: patchesOf({ instances: layout.instances, unused: [] }), plan };
  }

  /**
   * The layout an edited manifest that places devices by hand asks for.
   *
   * @throws RackError `RACK_SWAP_REJECTED` when a device file does not build or two devices
   *   share a name.
   */
  async #targetOf(manifest: RackManifest, builds: Map<string, Promise<Firmware>>): Promise<Target> {
    const devices = new Map<string, TargetDevice>();
    for (const { u, spec } of manifest.slots) {
      const source = resolveSource(spec.source, this.#baseDir);
      let build = builds.get(source);
      if (build === undefined) {
        build = this.#build(source);
        builds.set(source, build);
      }
      const firmware = await build.catch((error: unknown) => {
        throw new RackError("RACK_SWAP_REJECTED", messageOf(error));
      });
      const name =
        spec.name ??
        (await this.#describeForSwap(firmware, spec.config, spec.form ?? "sled")).model;
      if (devices.has(name)) {
        throw new RackError(
          "RACK_SWAP_REJECTED",
          `two devices are named ${name}; set name in slot()`,
        );
      }
      devices.set(name, { u, source, config: spec.config, form: spec.form });
    }
    return { devices, patch: manifest.patch, plan: undefined };
  }

  /**
   * Starts moving the running rack to a target layout:
   * - marks the devices that leave, which keep serving until nothing uses them;
   * - moves the devices that stay to their new slots, which restarts nothing;
   * - adopts the new wiring, and records the file, the form, and the configuration that the
   *   manifest gives each device, which its replacement, and not this step, starts it with.
   *
   * Plugs and replacements follow in the caller, and rewiring and unplugging in
   * {@link #finishChange}. Until the change ends, or unplugs its first device, two devices can
   * share a slot, or one lie below what it needs, and {@link #moveToFit} then moves the devices to
   * where what runs fits.
   *
   * @throws RackError `RACK_SWAP_REJECTED` when the devices that stay do not fit their new slots;
   *   nothing changes then.
   * @decision .agents/decisions/261116_233956-cold-swaps-and-restarts.md#applying-a-changed-plan
   */
  async #beginChange(target: Target, builds: Map<string, Promise<Firmware>>): Promise<Change> {
    const current = [...this.#slots.values()].filter((slot) => !slot.removed);
    const staying = current.filter((slot) => target.devices.has(slot.name));
    const leaving = current.filter((slot) => !target.devices.has(slot.name));
    const wanted = (slot: Slot) => target.devices.get(slot.name) as TargetDevice;
    // A reload of the hot-plug devices alone compares the devices of hot-plug files alone.
    // @decision .agents/decisions/261121_065823-hot-plug-directories.md#when-changes-apply
    const compares = (next: TargetDevice) =>
      target.running === undefined || next.hotplugSource === next.source;
    // The slots of a layout go with the heights of its new firmware, by which each step is checked.
    // @decision .agents/decisions/261223_010700-where-devices-sit.md#during-a-change
    const heights = new Map<Slot, number>();
    for (const slot of staying) {
      const next = wanted(slot);
      heights.set(slot, compares(next) ? await this.#newHeight(slot, next, builds) : slot.height);
    }
    if (target.plan === undefined) {
      const check = (height: (slot: Slot) => number) =>
        this.#checkLayout(
          staying.map((slot) => ({ name: slot.name, u: wanted(slot).u, height: height(slot) })),
        );
      try {
        check((slot) => slot.height);
      } catch (error) {
        try {
          check((slot) => heights.get(slot) as number);
        } catch {
          // Neither fits; the error names the heights that run.
          throw new RackError("RACK_SWAP_REJECTED", asRackError(error).message);
        }
      }
    }
    const models = [...(target.models?.values() ?? [])];
    for (const slot of leaving) {
      slot.removed = true;
      slot.leaving = true;
      slot.was = slot.u;
      // One that another device still uses stays, and its file has the form that the scan gives it.
      // A reload of the hot-plug devices alone gives it nothing.
      if (target.running !== undefined) continue;
      const model = models.find(({ source }) => source === slot.source);
      const { form, config } = slot.declared;
      slot.declared = { form: model?.form ?? form, config, source: model?.source };
    }
    this.#patch = target.patch;
    const forced = new Set<string>();
    const compared = new Set<string>();
    for (const slot of staying) {
      const next = wanted(slot);
      slot.was = slot.u;
      slot.next = heights.get(slot);
      slot.u = next.u;
      slot.source = next.source;
      slot.owner = next.owner;
      if (!compares(next)) continue;
      compared.add(slot.name);
      // A changed configuration and a changed form replace the device. The slot also keeps those of
      // the instance that it runs until the replacement installs one with the new ones, so that one
      // that fails leaves the device, and its resets, with what serves.
      // @decision .agents/decisions/261211_025602-chassis-details.md#a-change-of-form
      const { form = "sled", config, source } = next;
      const { declared } = slot;
      slot.declared = { form, config, source };
      // One that is down starts again when the manifest changes either, also back to what it ran
      // with last.
      // @decision .agents/decisions/261223_052414-configurations-that-ran.md#when-a-change-is-tried-again
      const down = slot.installed === null && !slot.busy;
      if (down && differs({ ...declared, declared: slot.declared })) forced.add(slot.name);
    }
    // Each device is given its form with its file, and with the firmware built from it, also when
    // it isn't replaced, or doesn't plug: the history can name that firmware all the same.
    // @decision .agents/decisions/261222_235822-new-instances-in-the-declared-form.md#which-form-a-new-instance-starts-in
    const give = async (name: string, form: Form, source: string) => {
      const built = await builds.get(source)?.catch(() => undefined);
      await this.#give(name, form, source, built?.hash);
    };
    for (const [name, next] of target.devices) {
      if (compares(next)) await give(name, next.form ?? "sled", next.source);
    }
    for (const { name, declared } of target.running === undefined ? leaving : []) {
      if (declared.source !== undefined) await give(name, declared.form, declared.source);
    }
    const arriving = [...target.devices].filter(([name]) => !this.#slots.has(name));
    arriving.sort(([, a], [, b]) => a.u - b.u);
    return { target, forced, compared, leaving, arriving, failedGroups: new Set() };
  }

  /**
   * Plugs a device that a change brings, and reports the outcome.
   *
   * @param how Whether it can wait: a plug takes no other device along.
   * @returns `undefined` when it can't go on yet: what runs doesn't serve each of its needs.
   */
  async #plugArriving(
    change: Change,
    name: string,
    next: TargetDevice,
    builds: Map<string, Promise<Firmware>>,
    how: Going,
  ): Promise<ReloadResult[] | undefined> {
    const { u, source, config, owner, hotplug, hotplugSource } = next;
    // The fixed instance whose firmware and form a copy of its model gets in a reload of the
    // hot-plug devices alone.
    const model = hotplugSource === source ? undefined : change.target.running?.get(source);
    let firmware: Firmware | undefined;
    try {
      try {
        let build = model ? Promise.resolve(model.firmware) : builds.get(source);
        if (build === undefined) {
          build = this.#build(source);
          builds.set(source, build);
        }
        firmware = await build;
        if (hotplugSource !== undefined && change.failedGroups.has(hotplugSource)) {
          throw new RackError("RACK_SWAP_REJECTED", `a device of its group failed to plug`);
        }
      } catch (error) {
        throw this.#swapFailed(name, "plug", null, firmware?.hash ?? null, asRackError(error));
      }
      if (how !== "for good") {
        // One whose firmware can't be read fails as it plugs.
        const form = model?.form ?? next.form ?? "sled";
        const fru = await this.#describeForSwap(firmware, config, form).catch(() => undefined);
        try {
          if (fru !== undefined) {
            const wiring = this.#wireNow({ name, u, fru, config, wiring: new Map() });
            this.#checkOwned([{ name, fru, wiring }]);
          }
        } catch {
          return undefined;
        }
      }
      const spec = mountSpec(source, { name, config, form: next.form });
      const kind = { hotplug: hotplug === true, owner, form: model?.form };
      await this.#plugSlot(u, spec, firmware, name, kind);
      return [{ device: name, from: null, to: firmware.hash, mode: "plug" }];
    } catch (error) {
      // A hot-plug group that doesn't plug is left out whole, copies included.
      // @decision .agents/decisions/261121_065823-hot-plug-directories.md#failures
      if (hotplugSource !== undefined && !change.failedGroups.has(hotplugSource)) {
        change.failedGroups.add(hotplugSource);
        this.#leaveOut(hotplugSource, error);
      }
      return [
        {
          device: name,
          from: null,
          to: firmware?.hash ?? null,
          mode: "plug",
          error: freshError(asRackError(error)),
        },
      ];
    }
  }

  /** The height that a device takes with the firmware that a change gives it. */
  async #newHeight(
    slot: Slot,
    next: TargetDevice,
    builds: ReadonlyMap<string, Promise<Firmware>>,
  ): Promise<number> {
    try {
      const firmware = await builds.get(next.source);
      if (firmware === undefined || firmware.hash === slot.firmware.hash) return slot.height;
      return (await this.#describeForSwap(firmware, next.config, next.form ?? "sled")).height;
    } catch {
      // Its replacement reports why it can't load, and leaves the device at the height it has.
      return slot.height;
    }
  }

  /**
   * Finishes moving the running rack to a target layout, after the replacements: rewires the
   * devices that stayed and were not replaced, moves those that stay to where what runs fits when
   * others leave, unplugs the devices that left once nothing uses them, from the top down, and
   * records the plan of a scanned rack.
   *
   * @param replaced Devices the replacements already rewired.
   * @param earlier Results so far, to tell whether every step succeeded.
   */
  async #finishChange(
    change: Change,
    replaced: ReadonlySet<string>,
    earlier: readonly ReloadResult[],
  ): Promise<ReloadResult[]> {
    const results: ReloadResult[] = [];
    // The copies of a hot-plug device that didn't start go again, with what the change leaves out.
    const failed: Slot[] = [];
    for (const [name, { hotplugSource }] of change.arriving) {
      if (hotplugSource === undefined || !change.failedGroups.has(hotplugSource)) continue;
      const slot = this.#slots.get(name);
      if (slot === undefined || slot.removed) continue;
      slot.removed = true;
      failed.push(slot);
    }
    for (const slot of this.#ordered()) {
      if (slot.removed || replaced.has(slot.name)) continue;
      // The plan of a reload of the hot-plug devices alone has the wires that the fixed ones run
      // with, so none of their needs turns here.
      if (change.target.running !== undefined && !slot.hotplug) continue;
      const from = slot.installed?.firmware.hash ?? null;
      const to = slot.firmware.hash;
      try {
        const wiring = this.#wire(slot);
        this.#checkOwned([{ name: slot.name, fru: slot.fru, wiring }]);
        await this.#rewire(slot, wiring);
      } catch (error) {
        const failure = this.#swapFailed(
          slot.name,
          "swap",
          from,
          to,
          asRackError(error),
          slot.busy ? undefined : slot,
        );
        results.push({ device: slot.name, from, to, mode: "hot", error: freshError(failure) });
      }
    }
    // A device that stays keeps what it uses too, around a cycle as well.
    // @decision .agents/decisions/261223_010700-where-devices-sit.md#during-a-change
    const used = (slot: Slot) => slot.removed && this.#usersOf(slot.name).length > 0;
    for (
      let kept = change.leaving.find(used);
      kept !== undefined;
      kept = change.leaving.find(used)
    ) {
      kept.removed = false;
    }
    // From here on, the every needs reach none of these, and the rest sits where it ends, so that
    // what they reach as the first of these leaves is what they reach at the end of the change.
    // @decision .agents/decisions/261226_001038-events-across-swaps.md#what-a-subscriber-gets
    for (const slot of change.leaving) slot.was = undefined;
    if (failed.length + change.leaving.length > 0) this.#moveToFit();
    for (const slot of failed.sort((a, b) => b.u - a.u)) {
      await this.#unplugSlot(slot, slot.firmware.hash).catch(() => undefined);
    }
    for (const slot of [...change.leaving].sort((a, b) => b.u - a.u)) {
      const from = slot.installed?.firmware.hash ?? null;
      const users = this.#usersOf(slot.name);
      if (users.length > 0) {
        slot.removed = false;
        const message = `${slot.name} is still used by ${users.join(", ")}`;
        const inUse = new RackError("RACK_SWAP_REJECTED", message);
        const failure = freshError(this.#swapFailed(slot.name, "unplug", from, null, inUse));
        results.push({ device: slot.name, from, to: from, mode: "unplug", error: failure });
        continue;
      }
      try {
        await this.#unplugSlot(slot, from);
        results.push({ device: slot.name, from, to: null, mode: "unplug" });
      } catch (error) {
        const failure = freshError(asRackError(error));
        results.push({ device: slot.name, from, to: from, mode: "unplug", error: failure });
      }
    }
    const plan = change.target.plan;
    if (plan !== undefined) {
      // Hot-plug devices that fail are left out; the fixed plan ran whole without them.
      // @decision .agents/decisions/261121_065823-hot-plug-directories.md#the-plan-file
      const complete = [...earlier, ...results].every(
        (result) =>
          result.error === undefined || change.target.devices.get(result.device)?.hotplug === true,
      );
      this.#plan = complete ? plan : this.#runningPlan(plan);
      // A full scan's models count with the plan that the rack runs, which a reload of the
      // hot-plug devices alone places them around: a reload that failed before it adopted its
      // target, such as one that the plan file refused, left the models of the plan that runs; and
      // the instances that a change adopted in part left running, which the scan may have lost,
      // keep the models that they had.
      // @decision .agents/decisions/261121_065823-hot-plug-directories.md#when-changes-apply
      const { models } = change.target;
      if (models !== undefined) {
        const known = new Map(models);
        for (const { model } of this.#plan.instances) {
          const kept = this.#fixedModels?.get(model);
          if (!known.has(model) && kept !== undefined) known.set(model, kept);
        }
        this.#fixedModels = known;
      }
      if (!complete) {
        this.#log("warn", "the new plan was applied in part; the plan file is unchanged");
      } else if (this.#planMode === "update") {
        await this.#writePlanFile(formatPlan(this.#manifest.name, plan));
      }
    }
    return results;
  }

  /**
   * Gives a device other wires. It keeps running, and only the calls of the needs whose provider
   * changes switch; one that is down has them from its next start on.
   *
   * @throws RackError `RACK_SWAP_REJECTED`, with nothing changed, while the device resets, and when
   *   a need of a running one would turn to a device that is down.
   */
  async #rewire(slot: Slot, wiring: Map<string, Wire>): Promise<void> {
    const changed = this.#checkTurn(slot, wiring);
    if (changed.length === 0) return;
    const instance = slot.installed;
    this.#keepGoodRun(slot);
    slot.wiring = wiring;
    this.#bind(slot.name);
    if (instance !== null) {
      instance.wiring = wiring;
      await Promise.all(
        changed.map(([need, wire]) => this.#backplane.relink(instance, need, wire)),
      );
    }
    this.#log("info", `${slot.name} rewired`, {
      needs: changed.map(([need, wire]) => `${need} -> ${wire.provider}.${wire.port}`),
    });
    // It can have waited for this, as can one that uses it have for its former provider.
    this.#changed();
  }

  /**
   * The wires that are new to a device, which it can get now.
   *
   * @throws RackError as {@link Rack.#rewire} does.
   */
  #checkTurn(slot: Slot, wiring: ReadonlyMap<string, Wire>): [need: string, wire: Wire][] {
    const changed = [...wiring].filter(([need, wire]) => {
      const before = slot.wiring.get(need);
      return before?.provider !== wire.provider || before?.port !== wire.port;
    });
    // The instance that a reset starts can have its wires already.
    if (changed.length > 0 && engaged(slot)) {
      throw new RackError("RACK_SWAP_REJECTED", `${slot.name} is resetting; try again later`);
    }
    for (const [need, wire] of changed) {
      if (slot.installed !== null && !this.#runs(wire.provider)) {
        throw cantTurn(slot.name, need, wire);
      }
    }
    return changed;
  }

  #runs(name: string): boolean {
    const instance = this.#slots.get(name)?.installed;
    return instance != null && !instance.dead;
  }

  /**
   * Wires the needs of a device that is to start, or to turn, now: to ports that what runs gives,
   * or what starts with it.
   *
   * @param frus What the devices that start together with it give.
   * @throws RackError `RACK_MANIFEST` when a need can't be wired, and `RACK_SWAP_REJECTED` when its
   *   provider doesn't serve it yet.
   */
  #wireNow(device: Wirable, frus: ReadonlyMap<string, Fru> = new Map()): Map<string, Wire> {
    const { name, fru } = device;
    const wiring = this.#wire(device, frus);
    for (const [need, { provider, port }] of wiring) {
      if (frus.has(provider)) continue;
      const where = `${name}.${need} needs ${provider}.${port}`;
      if (!fits(this.#slots.get(provider)?.fru.provides[port], fru.needs[need])) {
        const message = `${where}, which only the new firmware of ${provider} provides`;
        throw new RackError("RACK_SWAP_REJECTED", message);
      }
      if (!this.#runs(provider)) {
        throw new RackError("RACK_SWAP_REJECTED", `${where}, and ${provider} is down`);
      }
    }
    return wiring;
  }

  /**
   * Ends the start, an operation, a fallback, or a reset: wires the needs without a provider, moves
   * the devices to where what runs fits, when it doesn't where they sit, brings what their every
   * needs reach up to date, and lets go of the ports that no device has any more. A device whose
   * replacement failed still needs what its old firmware does, one that a change left out can stay,
   * and one that went back to earlier firmware can need another order.
   *
   * @decision .agents/decisions/261223_010700-where-devices-sit.md#when-the-devices-move
   * @decision .agents/decisions/261121_065823-hot-plug-directories.md#every-needs
   * @decision .agents/decisions/261226_001038-events-across-swaps.md#the-protocol
   */
  async #settle(): Promise<void> {
    if (this.#phase === "running") {
      await this.#wireUnserved();
      this.#moveToFit();
    }
    this.#freePorts();
    const synced = this.#syncEvery();
    this.#backplane.settled();
    await synced;
  }

  /**
   * Gives each need without a provider one that runs now, by the rule of a fallback, and so each
   * whose provider went back to firmware without its port. The other needs of the device keep
   * theirs. The log names a need that stays without one, once until it gets one.
   *
   * @decision .agents/decisions/261223_033214-contracts-that-move-between-devices.md#what-falls-back-together
   */
  async #wireUnserved(): Promise<void> {
    for (const slot of this.#ordered()) {
      if (slot.removed) continue;
      for (const [need, wire] of this.#unserved(slot)) {
        // While the provider is down, or the device resets, the need goes without until later.
        await this.#rewire(slot, new Map(slot.wiring).set(need, wire)).catch(() => undefined);
      }
      const lacking = this.#lacking(slot);
      for (const need of lacking) {
        if (slot.lacks.has(need) || slot.installed === null) continue;
        const { id } = slot.fru.needs[need] as NeedInfo;
        this.#log("warn", `${slot.name} runs without a provider for ${slot.name}.${need} (${id})`);
        slot.lacks.add(need);
      }
      for (const need of slot.lacks) if (!lacking.includes(need)) slot.lacks.delete(need);
    }
  }

  /** The needs of a device without a provider. */
  #lacking(slot: Slot, kept = this.#kept(slot)): string[] {
    const needs = Object.entries(slot.fru.needs);
    return needs.flatMap(([need, { every }]) => (every || kept.has(need) ? [] : [need]));
  }

  /**
   * The wires that the needs of a device without a provider get, by the rule of a fallback.
   *
   * @param orDown Whether a provider that serves nobody now counts as none.
   */
  #unserved(slot: Slot, orDown = false): [need: string, wire: Wire][] {
    const kept = this.#kept(slot);
    for (const [need, { provider }] of orDown ? [...kept] : []) {
      if (servesNobody(this.#slots.get(provider) as Slot)) kept.delete(need);
    }
    const lacking = this.#lacking(slot, kept);
    if (lacking.length === 0) return [];
    const wiring = this.#fallbackWires(slot, slot.fru, undefined, true, kept);
    return [...wiring].filter(([need]) => lacking.includes(need));
  }

  /** The wires that serve a device now, to compare with those of its next instance. */
  #serving(slot: Slot): ReadonlyMap<string, Wire> | undefined {
    return this.#runs(slot.name) ? this.#kept(slot) : undefined;
  }

  /** The wires that a device keeps, since their ports are there, by {@link Rack.#used}. */
  #kept(slot: Slot, group?: ReadonlyMap<string, Wired>): Map<string, Wire> {
    return new Map(this.#used(slot, group).map((use) => [use.need, use]));
  }

  /**
   * Moves the devices to where what runs fits. Moving changes only slot numbers.
   *
   * @decision .agents/decisions/261223_010700-where-devices-sit.md#where-they-go
   * @decision .agents/decisions/261223_010700-where-devices-sit.md#observation
   */
  #moveToFit(): void {
    const live = this.#ordered().filter((slot) => !slot.removed);
    const scanned = this.#manifest.scan !== undefined;
    const copies = this.#owners();
    // In a scanned rack, an every need reaches every device that provides the connector, which a
    // plan puts below the device; in a rack placed by hand, those that its manifest puts there.
    const reached = (slot: Slot) =>
      Object.values(slot.fru.needs).flatMap((info) =>
        !info.every
          ? []
          : live.filter(
              (other) =>
                other !== slot &&
                (scanned || other.u < slot.u) &&
                !copies.has(other.name) &&
                portsFor(other.fru, info).length === 1,
            ),
      );
    const { size } = this.#manifest;
    const { slots, cycles } = layoutOfRunning(
      live.map((slot) => ({
        name: slot.name,
        u: slot.u,
        height: slot.height,
        leftOut: slot.leaving,
        needs: this.#used(slot).map(({ provider }) => provider),
        reaches: reached(slot).map((other) => other.name),
      })),
      !scanned,
      size,
    );
    const moved: string[] = [];
    for (const slot of live) {
      const from = slot.was ?? slot.u;
      const at = slots.get(slot.name) as number;
      if (at !== slot.u && at !== from) moved.push(`${slot.name}: U${from} -> U${at}`);
      slot.u = at;
      slot.leaving = false;
      slot.was = undefined;
      slot.next = undefined;
    }
    if (moved.length > 0) this.#log("warn", "the devices moved to where what runs fits", { moved });
    const warnings = cycles.map((cycle) => ({
      message: `no order of slots puts every device above what it needs: ${cycle}`,
    }));
    const end = this.#room();
    if (end > size) {
      warnings.push({ message: `the devices end at U${end}, past the rack's ${size}U` });
    }
    for (const { message } of warnings) {
      if (!this.#unsettled.includes(message)) this.#log("warn", message);
    }
    this.#unsettled = warnings.map(({ message }) => message);
  }

  /**
   * The slots that devices have: the rack's size, or up to where they end, when that is past it.
   * Their heights are the ones that run, not those that a change gives them: its steps are checked
   * against this.
   */
  #room(): number {
    const there = this.#ordered().filter((slot) => !slot.removed);
    return Math.max(this.#manifest.size, ...there.map(({ u, height }) => u + height - 1));
  }

  /**
   * The models of a scanned rack as its instances run them, which can differ from their files, as
   * after a failed replacement, a fallback, or a rollback. A model's shared instance describes it,
   * or its first copy.
   *
   * @decision .agents/decisions/261223_010700-where-devices-sit.md#what-the-rack-records
   * @decision .agents/decisions/261121_065823-hot-plug-directories.md#where-hot-plug-devices-go
   */
  #runningModels(plan: Plan, known: ReadonlyMap<string, ModelSource>): Map<string, ModelSource> {
    const models = new Map(known);
    const copiesLast = [...plan.instances].sort(
      (a, b) => Number(a.owner !== undefined) - Number(b.owner !== undefined) || a.u - b.u,
    );
    const seen = new Set<string>();
    for (const { name, model } of copiesLast) {
      const source = models.get(model);
      const fru = this.#slots.get(name)?.fru;
      if (source === undefined || fru === undefined || seen.has(model)) continue;
      seen.add(model);
      const { height, priority, needs, provides } = fru;
      models.set(model, { ...source, type: { ...source.type, height, priority, needs, provides } });
    }
    return models;
  }

  /**
   * The plan of the fixed instances that a scanned rack actually runs, in the order in which they
   * sit: at the slots that `target` gives them, when the rack runs it whole, and otherwise from U1
   * up, as a plan does. A reload of the hot-plug devices alone places those devices around it.
   *
   * @decision .agents/decisions/261223_010700-where-devices-sit.md#what-the-rack-records
   * @decision .agents/decisions/261121_065823-hot-plug-directories.md#the-plan-file
   */
  #runningPlan(target: Plan): Plan {
    const models = new Map<string, string>();
    for (const { name, model } of [...(this.#plan?.instances ?? []), ...target.instances]) {
      models.set(name, model);
    }
    const owners = this.#owners();
    const fixed = this.#ordered().filter((slot) => !slot.removed && !slot.hotplug);
    const planned = [...target.instances].sort((a, b) => a.u - b.u);
    // A plan that runs whole keeps its slots. Otherwise a gap can be one that a failed step left.
    const whole =
      planned.length === fixed.length &&
      planned.every(
        ({ name, height }, i) => name === fixed[i]?.name && height === fixed[i]?.height,
      );
    let free = 1;
    const instances = fixed.map((slot, i): PlannedInstance => {
      const u = whole ? (planned[i] as PlannedInstance).u : free;
      free = u + slot.height;
      return {
        name: slot.name,
        model: models.get(slot.name) ?? slot.model,
        owner: owners.get(slot.name),
        u,
        height: slot.height,
        wiring: Object.fromEntries(slot.wiring),
      };
    });
    return { instances, unused: target.unused };
  }

  /**
   * Takes over an edited manifest. The rack keeps its name, its kind, and the values that hold for
   * its options, which need a restart to change; its size, devices, and wiring follow the new
   * manifest.
   *
   * @throws RackError `RACK_SWAP_REJECTED` for a change that needs a restart; `RACK_MANIFEST` for
   *   options that `rack()` refuses, in a manifest that another copy of racku made.
   */
  #adopt(manifest: RackManifest): void {
    if (!isRackManifest(manifest)) {
      throw new RackError("RACK_SWAP_REJECTED", "reload() takes a manifest created by rack()");
    }
    const old = this.#manifest;
    const restart = (what: string) =>
      new RackError("RACK_SWAP_REJECTED", `restart the rack to ${what}`);
    if (manifest.name !== old.name) throw restart("rename it");
    if ((manifest.scan === undefined) !== (old.scan === undefined)) {
      throw restart("switch between slots and scanned devices");
    }
    // What the devices run with, such as a watchdog, they got as they booted. An edit that changes
    // no value that holds passes, such as one of an option that start() gave.
    // @decision .agents/decisions/261227_205737-start-options-in-the-manifest.md#an-edited-manifest
    const next = optionsThatHold(this.#given, optionsOfManifest(manifest.name, manifest.options));
    const changed = OPTION_NAMES.filter((name) => next[name] !== this.#options[name]);
    if (changed.length > 0) {
      const changes = changed.map((name) => `${name} from ${this.#options[name]} to ${next[name]}`);
      throw restart(`change its options: ${changes.join(", ")}`);
    }
    this.#manifest = manifest;
  }

  async #swap(name: string, source: string | URL | undefined): Promise<void> {
    this.#requireRunning();
    if (source !== undefined) {
      try {
        this.#requireHandPlaced();
      } catch (error) {
        const from = this.#slots.get(name)?.installed?.firmware.hash ?? null;
        throw this.#swapFailed(name, "swap", from, null, asRackError(error));
      }
    }
    const slot = this.#slots.get(name);
    if (slot === undefined || slot.removed) {
      throw new RackError("RACK_NO_ROUTE", `no device named ${name}`);
    }
    const path = source === undefined ? slot.source : resolveSource(source, this.#baseDir);
    let firmware: Firmware;
    try {
      firmware = await this.#build(path, source !== undefined);
    } catch (error) {
      const from = slot.installed?.firmware.hash ?? null;
      if (slot.installed !== null && !slot.busy) slot.state = "degraded";
      const failure = new RackError("RACK_SWAP_REJECTED", messageOf(error));
      throw this.#swapFailed(name, "swap", from, null, failure, slot);
    }
    const builds = new Map([[path, Promise.resolve(firmware)]]);
    const replaced = await this.#replace(slot, firmware, path, builds);
    if (replaced?.error !== undefined) throw replaced.error;
  }

  /**
   * Replaces a device with new firmware, choosing the kind of replacement: a group with the
   * consumers of a contract that the new firmware changes, a cold swap when the old or the new
   * firmware declares `swap: "cold"`, and a hot swap otherwise.
   *
   * @param builds Firmware built for this replacement, by source; consumers of a changed
   *   contract take their new firmware from it, or are built into it.
   * @param done Collects the names of the devices replaced, so that a caller can skip them.
   * @param how In a reload, whether it may take others along, and whether it can wait.
   * @returns One result per device replaced or tried, and the error when the replacement failed;
   *   `undefined`, with nothing changed, when a replacement of a reload can't go on so yet.
   * @decision .agents/decisions/261116_233956-cold-swaps-and-restarts.md#choosing-the-kind-in-reload
   * @decision .agents/decisions/261211_025602-chassis-details.md#a-change-of-form
   */
  async #replace(
    slot: Slot,
    firmware: Firmware,
    source: string,
    builds: Map<string, Promise<Firmware>>,
    done: Set<string> = new Set(),
    how: Going = "for good",
  ): Promise<{ results: ReloadResult[]; error?: RackError } | undefined> {
    const from = slot.installed?.firmware.hash ?? null;
    const form = await this.#formFor(slot, firmware);
    let members: Member[];
    let cold: boolean;
    let readable = false;
    try {
      const config = nextConfig(slot, source);
      const coming = this.#coming?.get(slot.name);
      if (coming instanceof RackError) throw coming;
      const fru = coming?.fru ?? (await this.#describeForSwap(firmware, config, form));
      readable = true;
      const first = { slot, firmware, source, form, config };
      const group = await this.#groupFor(first, fru, builds, how !== "alone");
      members = group.members;
      if (how === "alone" && members.length > 1) return undefined;
      if (how !== "for good") {
        const wired = members.map(({ slot: { name, u, wiring }, config }) => {
          const fru = group.frus.get(name) as Fru;
          const wires = this.#wireNow({ name, u, fru, config, wiring }, group.frus);
          return { name, fru, wiring: wires };
        });
        this.#checkOwned(wired);
      }
      // Together, so that a refusal leaves every one of them as it is.
      const turns = [...group.turns];
      this.#checkOwned(turns.map(([{ name, fru }, wiring]) => ({ name, fru, wiring })));
      for (const [consumer, wiring] of turns) this.#checkTurn(consumer, wiring);
      await Promise.all(turns.map(([consumer, wiring]) => this.#rewire(consumer, wiring)));
      cold = members.length > 1 || slot.fru.swap === "cold" || fru.swap === "cold";
    } catch (error) {
      if (readable && how !== "for good") return undefined;
      this.#coming?.delete(slot.name);
      if (slot.installed !== null && !slot.busy) slot.state = "degraded";
      const failure = this.#swapFailed(
        slot.name,
        "swap",
        from,
        firmware.hash,
        asRackError(error),
        slot,
      );
      done.add(slot.name);
      return {
        results: [
          { device: slot.name, from, to: firmware.hash, mode: "hot", error: freshError(failure) },
        ],
        error: failure,
      };
    }
    for (const member of members) {
      done.add(member.slot.name);
      this.#coming?.delete(member.slot.name);
    }
    if (!cold) {
      try {
        await this.#swapSlot(members[0] as Member);
        return { results: [{ device: slot.name, from, to: firmware.hash, mode: "hot" }] };
      } catch (error) {
        const failure = asRackError(error);
        return {
          results: [
            {
              device: slot.name,
              from,
              to: firmware.hash,
              mode: "hot",
              error: freshError(failure),
            },
          ],
          error: failure,
        };
      }
    }
    return this.#replaceAll(members, new Set());
  }

  /** Runs {@link #replaceCold} and reports one result per member. */
  async #replaceAll(
    members: Member[],
    fresh: ReadonlySet<string>,
  ): Promise<{ results: ReloadResult[]; error?: RackError }> {
    const ordered = [...members].sort((a, b) => a.slot.u - b.slot.u);
    const results = ordered.map(
      (member): ReloadResult => ({
        device: member.slot.name,
        from: member.slot.installed?.firmware.hash ?? null,
        to: member.firmware.hash,
        mode: fresh.has(member.slot.name) ? "restart" : "cold",
      }),
    );
    try {
      await this.#replaceCold(ordered, fresh);
      return { results };
    } catch (error) {
      const failure = asRackError(error);
      // Each result gets an error of its own.
      // @decision .agents/decisions/261210_222701-error-data-in-reports.md#fresh-objects
      const failed = results.map((result) => ({ ...result, error: freshError(failure) }));
      return { results: failed, error: failure };
    }
  }

  /** Reads what a firmware declares, in the device's form, with the error code of a swap. */
  async #describeForSwap(firmware: Firmware, config: unknown, form: Form): Promise<Fru> {
    try {
      return await this.#describe(firmware, config, form);
    } catch (error) {
      throw new RackError("RACK_SWAP_REJECTED", asRackError(error).message);
    }
  }

  /**
   * Collects what a replacement needs: the devices that it must take along, which are every
   * consumer whose wired needs the new firmware no longer fits, with that consumer's own new
   * firmware, every provider whose own new firmware such a consumer waits for, and so on; and in a
   * reload, the consumers without new firmware whose needs turn to another provider first.
   *
   * @param first The device itself, with its new firmware, whose declarations `fru` holds.
   * @param together In a reload, whether a consumer without new firmware that can't turn goes
   *   along with the firmware that it runs.
   * @throws RackError `RACK_SWAP_REJECTED` when such a consumer can do neither.
   * @decision .agents/decisions/261116_233956-cold-swaps-and-restarts.md#contract-changes
   */
  async #groupFor(
    first: Member,
    fru: Fru,
    builds: Map<string, Promise<Firmware>>,
    together: boolean,
  ): Promise<Group> {
    const members = [first];
    const frus = new Map<string, Fru>([[first.slot.name, fru]]);
    const turns = new Map<Slot, Map<string, Wire>>();
    for (let index = 0; index < members.length; index++) {
      const member = members[index] as Member;
      const provider = member.slot;
      const provides = (frus.get(provider.name) as Fru).provides;
      for (const consumer of this.#ordered()) {
        if (consumer.removed || frus.has(consumer.name)) continue;
        const broken = this.#used(consumer).filter(
          (use) => use.provider === provider.name && !fits(provides[use.port], use.info),
        );
        const [lost] = broken;
        if (lost === undefined) continue;
        const { need, info, port } = lost;
        let why = misfit(`${consumer.name}.${need}`, provider.name, port, provides[port], info);
        const next = await this.#newOf(consumer, builds).catch((error: unknown) => {
          throw new RackError("RACK_SWAP_REJECTED", `${why}; ${messageOf(error)}`);
        });
        if (next !== undefined) {
          members.push(next.member);
          frus.set(consumer.name, next.fru);
          continue;
        }
        why += `; ${consumer.name} has no new firmware to replace with it`;
        if (this.#coming === undefined) throw new RackError("RACK_SWAP_REJECTED", why);
        const { firmware, source, form, config } = consumer;
        // One that is faulted starts again only at an operation, so where the others go along, it
        // turns to what the group, or the rest of the reload, brings. So does one whose reset waits
        // for a provider, since it would keep the group from starting.
        // @decision .agents/decisions/261224_055131-starting-once-providers-run.md#operations
        const idle = consumer.state === "faulted" || consumer.waits.length > 0;
        const later = idle && together;
        if (!idle && !this.#runs(consumer.name)) {
          throw new RackError("RACK_SWAP_REJECTED", `${why}: ${consumer.name} is down`);
        }
        try {
          const needs = Object.fromEntries(broken.map(({ need, info }) => [need, info]));
          const { name, u, fru, config, wiring } = consumer;
          const turning = { name, u, fru: { ...fru, needs }, config, wiring };
          const turned = later ? this.#wire(turning, frus) : this.#wireNow(turning, frus);
          for (const { provider } of turned.values()) {
            if (!later && frus.has(provider)) throw new Error(`${provider} is replaced with it`);
          }
          turns.set(consumer, new Map([...(turns.get(consumer) ?? consumer.wiring), ...turned]));
        } catch (error) {
          try {
            if (!together) throw error;
            // It goes along, to a port that the group brings, or that a running device gives it.
            const wiring = this.#wire(consumer, frus);
            for (const { need } of broken) {
              const { provider } = wiring.get(need) as Wire;
              if (frus.has(provider) || this.#comingFru(provider) || this.#runs(provider)) continue;
              throw new Error(`${provider}, which is to provide it, is down`);
            }
          } catch (reason) {
            throw new RackError("RACK_SWAP_REJECTED", `${why}: ${messageOf(reason)}`);
          }
          members.push({ slot: consumer, firmware, source, form, config });
          frus.set(consumer.name, consumer.fru);
        }
      }
      await this.#takeProviders(member, members, frus, builds);
    }
    for (const member of members) turns.delete(member.slot);
    return { members, frus, turns };
  }

  /**
   * The new firmware with which an operation can replace a device along with another: in a reload,
   * that of a device that it is still to replace, for its firmware, its configuration, or its form.
   *
   * @throws the reason why its file doesn't build, or its firmware can't be read.
   */
  async #newOf(slot: Slot, builds: Map<string, Promise<Firmware>>): Promise<Coming | undefined> {
    if (this.#coming !== undefined) {
      const coming = this.#coming.get(slot.name);
      return coming instanceof RackError ? undefined : coming;
    }
    const { source } = slot;
    let build = builds.get(source);
    if (build === undefined) {
      build = this.#build(source);
      builds.set(source, build);
    }
    const firmware = await build.catch((error: unknown) => {
      throw new Error(`${slot.name} does not build: ${messageOf(error)}`);
    });
    if (firmware.hash === slot.firmware.hash) return undefined;
    const form = await this.#formFor(slot, firmware);
    const config = nextConfig(slot, source);
    const fru = await this.#describeForSwap(firmware, config, form);
    return { member: { slot, firmware, source, form, config }, fru };
  }

  /**
   * Adds to a group the devices that one of its members waits for: a need of the member's new
   * firmware asks for a contract that such a device gives only with new firmware of its own, which
   * the operation built to replace it with. One edit can change the contracts of two providers and
   * a consumer of both, and neither provider can change without the other then.
   */
  async #takeProviders(
    { slot: member, config }: Member,
    members: Member[],
    frus: Map<string, Fru>,
    builds: Map<string, Promise<Firmware>>,
  ): Promise<void> {
    for (const [need, info] of Object.entries((frus.get(member.name) as Fru).needs)) {
      if (info.every) continue;
      // The need's patch names its port; without one, any port of a device below can serve it.
      const patch = this.#patchFor(member.name, need, info, config);
      const target = patch && parseAddress(patch[1]);
      const near = this.#ordered().filter(
        (slot) =>
          !slot.removed && (target === undefined ? slot.u < member.u : slot.name === target.device),
      );
      const serves = ({ provides }: Fru) =>
        target === undefined
          ? Object.values(provides).some((port) => fits(port, info))
          : fits(provides[target.port], info);
      // One that serves it now, and still does by the same port once the operation is done.
      const stays = ({ name, fru }: Slot) => {
        const given = frus.get(name);
        if (given !== undefined) return serves(given);
        const later = (this.#comingFru(name) ?? fru).provides;
        const both = Object.entries(fru.provides).filter(([port]) => fits(later[port], info));
        return serves({ ...fru, provides: Object.fromEntries(both) });
      };
      if (near.some(stays)) continue;
      for (const slot of near) {
        if (frus.has(slot.name)) continue;
        // A swap or a restart takes none along whose file it didn't build.
        if (this.#coming === undefined && !builds.has(slot.source)) continue;
        // One whose new firmware can't be read gives nothing; its own replacement says why.
        const next = await this.#newOf(slot, builds).catch(() => undefined);
        if (next === undefined || !serves(next.fru)) continue;
        members.push(next.member);
        frus.set(slot.name, next.fru);
        break;
      }
    }
  }

  /**
   * Replaces a group of devices without letting an old and a new instance overlap:
   * 1. Boots every new instance in standby and checks how it fits. A failure changes nothing.
   * 2. Stops the old instances, each before those that it uses, held and drained right before it
   *    stops, so a device that is still finishing calls can reach the devices that it uses.
   * 3. Starts the new instances from the bottom up, each restoring its predecessor's snapshot
   *    unless it is in `fresh`, and installs each one.
   *
   * When a start fails, the whole group starts again from its old firmware and snapshots, and
   * a device whose old firmware fails too resets.
   *
   * @param crash For a group fallback, the device that crashed on probation, and its crash. That
   *   device is installed `degraded`, with the crash as its error, as a single device's fallback
   *   does, and so is each other one that is down after a crash of its own. One that runs its
   *   known-good firmware isn't, since a reset would have followed its crash.
   * @throws RackError the first failure, after every member has been reported.
   * @decision .agents/decisions/261116_233956-cold-swaps-and-restarts.md#cold-swaps
   * @decision .agents/decisions/261116_233956-cold-swaps-and-restarts.md#restarts
   */
  async #replaceCold(
    members: Member[],
    fresh: ReadonlySet<string>,
    crash?: { device: string; error: string },
  ): Promise<void> {
    const ordered = [...members].sort((a, b) => a.slot.u - b.slot.u);
    const modeOf = (member: Member): ReloadMode =>
      fresh.has(member.slot.name) ? "restart" : "cold";
    // In a fallback, a crash took the instances of one or more of them, and their records name the
    // firmware that crashed: one without it would leave the group's rollback nothing to go back to.
    // @decision .agents/decisions/261117_005743-fallback-rollback-and-history.md#update-history
    const fromOf = new Map(
      ordered.map(({ slot }) => {
        const ran = crash === undefined ? slot.installed?.firmware : slot.firmware;
        return [slot, ran?.hash ?? null];
      }),
    );
    // The records of a group replacement share a group, and its devices share their probation.
    const group: GroupKey | undefined =
      ordered.length > 1 ? { devices: ordered.map((m) => m.slot.name) } : undefined;
    const report = (failure: RackError): RackError => {
      for (const m of ordered) {
        const from = fromOf.get(m.slot) ?? null;
        this.#swapFailed(
          m.slot.name,
          "swap",
          from,
          m.firmware.hash,
          failure,
          m.slot,
          modeOf(m),
          group,
        );
      }
      return failure;
    };
    const waited = await this.#endWaits(ordered.map(({ slot }) => slot));
    const busy = ordered.find((m) => m.slot.busy);
    if (busy !== undefined) {
      for (const slot of waited) this.#recover(slot);
      throw report(
        new RackError("RACK_SWAP_REJECTED", `${busy.slot.name} is resetting; try again later`),
      );
    }
    // A crash while a slot was busy, of its old firmware's instance, was counted but not reset; the
    // reset starts now.
    // @decision .agents/decisions/261115_222025-p0-api-details.md#resets
    const giveUp = (failure: RackError): RackError => {
      for (const { slot } of ordered) slot.busy = false;
      report(failure);
      for (const { slot } of ordered) {
        if (slot.installed === null && slot.state !== "faulted") this.#recover(slot);
      }
      return failure;
    };
    const before = new Map(ordered.map((m) => [m.slot, snapshotOf(m.slot)]));
    for (const m of ordered) {
      m.slot.busy = true;
      m.slot.state = "swapping";
    }
    const neos = new Map<Slot, Instance>();
    const wired = new Map<string, Wired>();
    let starting = ordered;
    try {
      for (const m of ordered) {
        neos.set(
          m.slot,
          await this.#boot(
            m.firmware,
            m.slot.name,
            m.slot.u,
            m.config,
            "RACK_SWAP_REJECTED",
            m.form,
          ),
        );
      }
      const frus = new Map(
        ordered.map((m) => [m.slot.name, (neos.get(m.slot) as Instance).fru as Fru]),
      );
      // In a fallback, each counts with its wires from before the update until it gets its own, so
      // that no `own` need takes a device that another of them goes back to.
      for (const [name, fru] of frus) {
        const had = crash === undefined ? undefined : this.#knownGood.get(name)?.ran.wiring;
        wired.set(name, { name, fru, wiring: had ?? new Map() });
      }
      for (const m of ordered) {
        const neo = neos.get(m.slot) as Instance;
        const { config } = m;
        const { name, u, wiring } = m.slot;
        const fru = frus.get(name) as Fru;
        if (crash === undefined) {
          if (fru.height !== m.slot.height) this.#checkPlace({ name, u, height: fru.height });
          const running = m.staysWired ? m.slot.fru : undefined;
          neo.wiring = this.#wire({ name, u, fru, config, wiring }, frus, running);
        } else {
          neo.wiring = this.#wireFallback(m.slot, fru, wired);
        }
        wired.set(name, { name, fru, wiring: neo.wiring, served: this.#serving(m.slot) });
      }
      // A device outside a fallback, which uses a port that goes with it, loses that port, as after
      // the fallback of one device.
      if (crash === undefined) this.#checkFit([...wired.values()]);
      else starting = startOrder(ordered, (m) => (neos.get(m.slot) as Instance).wiring);
    } catch (error) {
      await Promise.all([...neos].map(([slot, neo]) => this.#end(neo, slot.name)));
      for (const { slot } of ordered) {
        const was = before.get(slot) as SlotRecord;
        if (slot.installed !== null) slot.state = "degraded";
        else slot.state = was.running ? "resetting" : was.state;
      }
      const held = ordered.filter(({ slot }) => slot.held);
      await Promise.all(held.map(({ slot }) => this.#backplane.release(slot)));
      throw giveUp(asRackError(error));
    }
    // Requests are break-before-make here: the old instances stop before the new ones start.
    // @decision .agents/decisions/261116_233956-cold-swaps-and-restarts.md#three-ways-to-replace-an-instance
    const states = new Map<Slot, { state: unknown; from: string }>();
    /** The crash of each device that a fallback brings back after one on probation. */
    const crashes = new Map<string, string>();
    for (const m of startOrder(ordered, (m) => m.slot.wiring).reverse()) {
      const { name, installed, crash: own } = m.slot;
      if (crash?.device === name) crashes.set(name, crash.error);
      else if (crash !== undefined && installed === null && !this.#runsKnownGood(m.slot)) {
        if (own !== undefined) crashes.set(name, own);
      }
      this.#keepGoodRun(m.slot);
      const { restore } = (neos.get(m.slot) as Instance).fru as Fru;
      // One that was down before had no state left to hand over.
      const { running } = before.get(m.slot) as SlotRecord;
      const takes = restore && running && !fresh.has(name);
      const saved = await this.#stopForReplacement(m.slot, takes);
      if (saved !== undefined) states.set(m.slot, saved);
    }
    const started: Member[] = [];
    let failure: RackError | undefined;
    // A new instance starts only once the old one's thread has stopped.
    // @decision .agents/decisions/261117_185131-ending-instances.md#stuck-threads
    const jammed = ordered.find((m) => this.#stuckDevice(m.slot.name) !== undefined);
    if (jammed !== undefined) {
      failure =
        this.#stuckDevice(jammed.slot.name)?.form === "chassis"
          ? new RackError(
              "RACK_DEVICE_FAULT",
              `${jammed.slot.name}: the old instance's process did not end within ${this.#hookTimeout} ms; it is stuck`,
            )
          : new RackError(
              "RACK_DEVICE_FAULT",
              `${jammed.slot.name}: the old instance's thread did not stop within ${this.#hookTimeout} ms; it is stuck in native code`,
            );
    } else {
      for (const m of starting) {
        const neo = neos.get(m.slot) as Instance;
        try {
          await this.#startReplacement(m.slot, neo, states.get(m.slot));
          if (crash === undefined) this.#checkFit([...wired.values()]);
          const crashed = crashes.get(m.slot.name);
          await this.#installReplacement(
            m.slot,
            neo,
            m.firmware,
            m.source,
            crashed === undefined ? undefined : { state: "degraded", error: crashed },
          );
          started.push(m);
        } catch (error) {
          // A device that a fallback starts while a provider of its is down doesn't keep the others
          // from going back: it goes back too, and resets from there.
          // @decision .agents/decisions/261224_055131-starting-once-providers-run.md#as-several-devices-go-back
          if (crash !== undefined && this.#lacked(wiredOf(neo), neo.began)) {
            await this.#goBackLate(m, neo, error, crashes.get(m.slot.name));
            started.push(m);
            continue;
          }
          failure = asRackError(error);
          break;
        }
      }
    }
    if (failure !== undefined) {
      await this.#rollBackCold(ordered, neos, before, states, started);
      throw giveUp(failure);
    }
    for (const m of ordered) {
      m.slot.busy = false;
      const from = fromOf.get(m.slot) ?? null;
      const mode = modeOf(m);
      this.#emit(
        { type: "swap", device: m.slot.name, action: "swap", mode, from, to: m.firmware.hash },
        group,
      );
      this.#log("info", `${m.slot.name} ${mode === "restart" ? "restarted" : "swapped cold"}`, {
        from,
        to: m.firmware.hash,
      });
      // A crash while the slot was busy was counted but not reset; the reset starts now.
      // @decision .agents/decisions/261115_222025-p0-api-details.md#resets
      if ((neos.get(m.slot) as Instance).dead && m.slot.installed === null) {
        this.#recover(m.slot, crashes.has(m.slot.name) ? m.slot.crash : undefined);
      }
    }
  }

  /**
   * Gives a slot the known-good firmware of a group's fallback without an instance, since the one
   * that was to serve failed to start. A reset starts the next one, once the fallback has ended.
   *
   * @param crash The crash on probation after which the device goes back, if it had one.
   */
  async #goBackLate(
    { slot, firmware, source }: Member,
    neo: Instance,
    error: unknown,
    crash: string | undefined,
  ): Promise<void> {
    await this.#end(neo, slot.name);
    fill(slot, null);
    Object.assign(slot, fieldsOf(neo, firmware, source));
    slot.state = "resetting";
    slot.crashes = [];
    this.#countCrash(slot, neo, reportedOf(error), false);
    slot.crash = crash;
    slot.startsServed = true;
    await this.#backplane.release(slot);
  }

  /**
   * Stops the installed instance of a slot for a cold replacement: holds the slot, lets the
   * instance finish its calls, takes its snapshot when asked, powers it off, and ends it. The
   * slot stays held, without an instance, until the next one is installed. When the instance's
   * thread doesn't stop, the rack records it as stuck.
   *
   * @param takeSnapshot The next instance takes the state of the one that ran as the replacement
   *   began, which the log lacks when that one ended before it could give it.
   * @returns The snapshot and the firmware it came from, when one was taken.
   */
  async #stopForReplacement(
    slot: Slot,
    takeSnapshot: boolean,
  ): Promise<{ state: unknown; from: string } | undefined> {
    const old = slot.installed;
    const markers = await this.#backplane.hold(slot);
    if (old === null) {
      if (takeSnapshot && slot.fru.snapshot) this.#startsWithoutState(slot.name);
      // A watchdog can have bitten it while the new one booted, and its thread still be ending.
      // @decision .agents/decisions/261117_185131-ending-instances.md#stuck-threads
      await this.#stopping(slot.name);
      return undefined;
    }
    // Its listeners leave service with its calls held; nothing listens until the next instance.
    // @decision .agents/decisions/261118_070617-panels-as-devices.md#cold-swaps-restarts-and-resets
    await this.#unlisten(old, 1012, { log: true });
    const alive = !old.dead;
    const saved = await this.#powerDown(old, markers, takeSnapshot);
    fill(slot, null);
    const stopped = this.#end(old, slot.name);
    if (alive) this.#poweredOff(old);
    await stopped;
    return saved;
  }

  /** Powers a standby instance on, restoring `saved` when given; throws when any step fails. */
  async #startReplacement(
    slot: Slot,
    instance: Instance,
    saved: { state: unknown; from: string; stale?: boolean } | undefined,
  ): Promise<void> {
    await this.#backplane.connect(instance);
    await this.#powerOnHook(instance);
    instance.poweredOn = true;
    await instance.hook("selfTest", this.#hookTimeout);
    if (saved !== undefined) await instance.hook("restore", this.#hookTimeout, saved);
    await instance.hook("activate", this.#hookTimeout);
    instance.active = true;
    await this.#listen(instance);
    if (instance.dead) {
      throw new RackError(
        "RACK_SWAP_REJECTED",
        `${slot.name}: the new instance exited while it started`,
      );
    }
  }

  /**
   * Installs a started instance in its slot, which switches the held calls to it.
   *
   * @param outcome The state and error the slot reports from the moment the instance is
   *   installed: `degraded` after a fallback or a rollback, so status() never shows it online in
   *   between.
   */
  async #installReplacement(
    slot: Slot,
    instance: Instance,
    firmware: Firmware,
    source: string,
    outcome: { state: "online" | "degraded"; error?: string } = { state: "online" },
  ): Promise<void> {
    fill(slot, instance);
    Object.assign(slot, fieldsOf(instance, firmware, source));
    slot.state = outcome.state;
    slot.error = outcome.error;
    slot.crashes = [];
    // From now on, since a crash of theirs can come before the rest of the group has started.
    this.#bind(slot.name);
    await this.#backplane.install(slot, instance, null);
    if (!instance.dead) this.#powered(instance);
  }

  /**
   * Brings a group back to its old firmware after a cold replacement failed to start: stops the
   * new instances already installed, from the top down, then starts the old firmware with the
   * snapshots taken before, each device after those that it needs, in the form that it ran in. Its
   * `restore` hears that the snapshot is stale when the new instance had gone on from it. A device
   * whose old firmware fails too is left without an instance, for a reset to start one, and the
   * calls held for it fail.
   *
   * @decision .agents/decisions/261223_010700-where-devices-sit.md#wires
   * @decision .agents/decisions/261226_183908-connected-racks.md#a-state-that-another-instance-went-on-from
   */
  async #rollBackCold(
    ordered: Member[],
    neos: ReadonlyMap<Slot, Instance>,
    before: ReadonlyMap<Slot, SlotRecord>,
    states: ReadonlyMap<Slot, { state: unknown; from: string }>,
    started: Member[],
  ): Promise<void> {
    for (const m of [...started].reverse()) await this.#stopForReplacement(m.slot, false);
    // A new instance that powered on may hold what the old firmware needs, such as a lock, so
    // it powers off before the old firmware starts again.
    for (const [slot, neo] of neos) {
      const answered = neo.dead || !neo.active || (await this.#bestEffort(neo, "deactivate"));
      if (answered && !neo.dead && neo.poweredOn) await this.#bestEffort(neo, "powerOff");
      await this.#end(neo, slot.name);
    }
    const wiresOf = (m: Member) => (before.get(m.slot) as SlotRecord).fields.wiring;
    for (const m of startOrder(ordered, wiresOf)) {
      const was = before.get(m.slot) as SlotRecord;
      Object.assign(m.slot, was.fields);
      if (!was.running) {
        m.slot.state = was.state;
        await this.#backplane.release(m.slot);
        continue;
      }
      let instance: Instance | undefined;
      try {
        // The slot's form and configuration, put back with the rest, are the ones that served, not
        // those that a change failed to start.
        // @decision .agents/decisions/261211_025602-chassis-details.md#a-change-of-form
        // @decision .agents/decisions/261223_052414-configurations-that-ran.md#which-configuration-a-new-instance-gets
        instance = await this.#boot(
          was.fields.firmware,
          m.slot.name,
          m.slot.u,
          was.fields.config,
          "RACK_SWAP_REJECTED",
          was.fields.form,
        );
        instance.wiring = was.fields.wiring;
        const saved = states.get(m.slot);
        const stale = neos.get(m.slot)?.wentOn === true;
        await this.#startReplacement(m.slot, instance, saved && { ...saved, stale });
        await this.#installReplacement(m.slot, instance, was.fields.firmware, was.fields.source, {
          state: "degraded",
        });
      } catch (error) {
        this.#log("error", `${m.slot.name}: the old firmware did not start again`, {
          error: reportedError(error),
        });
        // @decision .agents/decisions/261224_055131-starting-once-providers-run.md#when-the-old-firmware-doesnt-start-either
        const lacked = this.#lacked(m.slot, instance?.began ?? Number.POSITIVE_INFINITY);
        const counts = !this.#lacked(m.slot, m.slot.failed);
        // Its thread would go on beside the instance that the reset starts.
        // @decision .agents/decisions/261117_185131-ending-instances.md#ending-an-instance
        if (instance !== undefined) await this.#end(instance, m.slot.name);
        fill(m.slot, null);
        if (this.#stuckDevice(m.slot.name) !== undefined) {
          // @decision .agents/decisions/261117_185131-ending-instances.md#stuck-threads
          m.slot.state = "faulted";
        } else {
          m.slot.state = "resetting";
          this.#countCrash(m.slot, instance, reportedOf(error), counts);
          // It can have come for want of a provider, so a probation doesn't take the device back.
          if (lacked) m.slot.crash = undefined;
          m.slot.startsServed = true;
        }
        await this.#backplane.release(m.slot);
      }
    }
  }

  /**
   * Stops a device completely and starts it again from scratch, rebuilt from its file and
   * without its state, as a cold replacement; then reloads its direct consumers so they run
   * their `powerOn` again against it.
   *
   * @decision .agents/decisions/261116_233956-cold-swaps-and-restarts.md#restarts
   */
  async #restart(name: string, cascade: boolean): Promise<ReloadResult[]> {
    this.#requireRunning();
    const slot = this.#slots.get(name);
    if (slot === undefined || slot.removed) {
      throw new RackError("RACK_NO_ROUTE", `no device named ${name}`);
    }
    const from = slot.installed?.firmware.hash ?? null;
    const builds = new Map<string, Promise<Firmware>>();
    let members: Member[];
    try {
      const build = this.#build(slot.source);
      builds.set(slot.source, build);
      const firmware = await build.catch((error: unknown) => {
        throw new RackError("RACK_SWAP_REJECTED", messageOf(error));
      });
      const form = await this.#formFor(slot, firmware);
      const config = nextConfig(slot, slot.source);
      const fru = await this.#describeForSwap(firmware, config, form);
      const first = { slot, firmware, source: slot.source, form, config };
      members = (await this.#groupFor(first, fru, builds, true)).members;
    } catch (error) {
      throw this.#swapFailed(name, "swap", from, null, asRackError(error), slot, "restart");
    }
    const { results, error } = await this.#replaceAll(members, new Set([name]));
    if (error !== undefined) throw error;
    if (!cascade) return results;
    const replaced = new Set(members.map((member) => member.slot.name));
    const since = slot.installed?.began ?? Number.POSITIVE_INFINITY;
    const uses = (consumer: Slot) =>
      !consumer.removed &&
      !replaced.has(consumer.name) &&
      this.#used(consumer).some(({ provider }) => provider === name);
    // One that still starts from before is replaced too, once it runs. One that has started since,
    // that does so now, or that is to by itself, uses the new instance already.
    // @decision .agents/decisions/261224_055131-starting-once-providers-run.md#operations
    const quiet = await this.#untilQuiet(this.#ordered().filter(uses));
    for (const consumer of this.#ordered()) {
      if (!uses(consumer)) continue;
      if (quiet ? consumer.busy : consumer.waits.length > 0) continue;
      if ((consumer.installed?.began ?? 0) > since) continue;
      const { firmware: current, source, form, config } = consumer;
      const member = { slot: consumer, firmware: current, source, form, config, staysWired: true };
      if (consumer.fru.swap === "cold") {
        results.push(...(await this.#replaceAll([member], new Set())).results);
        continue;
      }
      const hash = consumer.installed?.firmware.hash ?? null;
      try {
        await this.#swapSlot(member);
        results.push({ device: consumer.name, from: hash, to: current.hash, mode: "hot" });
      } catch (failure) {
        results.push({
          device: consumer.name,
          from: hash,
          to: current.hash,
          mode: "hot",
          error: freshError(failure),
        });
      }
    }
    return results;
  }

  /**
   * Runs the swap sequence: standby instance, compatibility check, `powerOn` and `selfTest`,
   * handover, one-step switch, and retirement of the old instance; rolls back on failure.
   *
   * An old instance that ends before the switch, or that the rack ends since it doesn't answer,
   * leaves nothing to go back to, so the swap goes on without it, and the device's calls wait for
   * the new instance from then on. The thread of the old one ends before the new one activates, but
   * one that is stuck keeps only a new instance out that hasn't powered on yet, or that has to
   * listen alone on a port which the thread still has.
   *
   * The slot takes the form and the configuration of the new instance only when that is
   * installed, so a swap that fails leaves the old instance serving, and its resets, with its own.
   *
   * @decision .agents/decisions/261227_210334-hot-swaps-of-hung-devices.md#what-the-swap-does-then
   * @decision .agents/decisions/261211_025602-chassis-details.md#a-change-of-form
   */
  async #swapSlot({ slot, firmware, source, form, config, staysWired }: Member): Promise<void> {
    const waited = (await this.#endWaits([slot])).size > 0;
    const from = slot.installed?.firmware.hash ?? null;
    if (slot.busy) {
      const busy = new RackError(
        "RACK_SWAP_REJECTED",
        `${slot.name} is resetting; try again later`,
      );
      throw this.#swapFailed(slot.name, "swap", from, firmware.hash, busy);
    }
    slot.busy = true;
    const old = slot.installed;
    slot.state = "swapping";
    let neo: Instance | undefined;
    let deactivating = false;
    let markers: Marker[] = [];
    /** The listeners' switch: what the new instance bound and the old one stopped. */
    let handover: { bound: string[]; stopped: string[] } | undefined;
    /** The old instance stopped listening. */
    let switched = false;
    /**
     * Waits until an old instance that has died meanwhile, as by a watchdog's bite, holds its ports
     * no more, which it does until its thread has stopped.
     *
     * @decision .agents/decisions/261117_185131-ending-instances.md#stuck-threads
     */
    const untilGone = async () => {
      if (!old?.dead || (await this.#end(old, slot.name))) return;
      const stuck = this.#stuckDevice(slot.name);
      // It can have stopped since the rack found it stuck.
      if (stuck === undefined) return;
      throw new RackError("RACK_SWAP_REJECTED", this.#stuckMessage(slot.name, stuck));
    };
    /**
     * Binds the new instance's listeners while the slot is held, then stops the old ones: make
     * before break, where the two share a port. A bind that fails then fails the swap while the
     * old ones listen. The other listeners bind once the old ones have stopped.
     *
     * @decision .agents/decisions/261226_221627-listener-handover.md#the-switch-in-a-hot-swap
     */
    const switchListeners = async (next: Instance) => {
      const bound = await this.#listen(next, true, old ?? undefined);
      let stopped: string[] = [];
      if (old !== null && !old.dead) {
        const confirmed = await this.#unlisten(old, 1012, { again: true });
        switched = true;
        if (confirmed === undefined) {
          const why = `did not confirm within ${this.#hookTimeout} ms that its listeners stopped`;
          this.#lose(slot, old, why);
        }
        stopped = confirmed ?? [];
      }
      if (silent(next)) await untilGone();
      bound.push(...(await this.#listen(next, true)));
      handover = { bound, stopped };
    };
    try {
      neo = await this.#boot(firmware, slot.name, slot.u, config, "RACK_SWAP_REJECTED", form);
      const fru = neo.fru as Fru;
      const { name, u, wiring } = slot;
      if (fru.height !== slot.height) this.#checkPlace({ name, u, height: fru.height });
      const running = staysWired ? slot.fru : undefined;
      neo.wiring = this.#wire({ name, u, fru, config, wiring }, undefined, running);
      const wired = [{ name, fru, wiring: neo.wiring, served: this.#serving(slot) }];
      this.#checkFit(wired);
      // A standby instance can call its needs from powerOn on; events reach it once installed.
      await this.#backplane.connect(neo);
      // powerOn checks the ports at which no instance of the device listens.
      await untilGone();
      await this.#powerOnHook(neo);
      neo.poweredOn = true;
      await neo.hook("selfTest", this.#hookTimeout);
      // Background tasks are break-before-make: the old ones stop before the new ones start.
      if (old !== null && !old.dead) {
        deactivating = true;
        try {
          await old.hook("deactivate", this.#hookTimeout);
          old.active = false;
        } catch (error) {
          if (timedOut(error)) {
            this.#lose(slot, old, `did not answer deactivate within ${this.#hookTimeout} ms`);
          }
          if (!old.dead) throw error;
        }
      }
      const handsOver = old?.fru?.snapshot === true && fru.restore;
      if (old !== null && (handsOver || old.dead)) {
        // The old instance stops taking requests before it drains, so every request during the
        // handover waits for the new instance and sees the restored state.
        markers = await this.#backplane.hold(slot);
        await switchListeners(neo);
      }
      if (old !== null && handsOver) {
        const saved = await this.#takeState(slot, old, markers);
        if (saved === undefined) this.#startsWithoutState(slot.name);
        else await neo.hook("restore", this.#hookTimeout, saved);
      }
      // What an old instance that is gone still holds, it holds until its thread ends.
      if (old?.dead) await this.#end(old, slot.name);
      await neo.hook("activate", this.#hookTimeout);
      neo.active = true;
      this.#requireRunning();
      // Every switch is held first, so two instances of the slot never both receive new calls.
      // @decision .agents/decisions/261116_024226-backplane-links.md#wiring-and-routing
      markers = await this.#backplane.hold(slot);
      if (handover === undefined) await switchListeners(neo);
      // The new instance may have exited while the hold waited; it must not be installed then.
      if (neo.dead) {
        throw new RackError(
          "RACK_SWAP_REJECTED",
          `${slot.name}: the new instance exited before the switch`,
        );
      }
      this.#checkFit(wired);
    } catch (error) {
      // A switch goes back: the old instance listens again while the new one still holds the
      // ports, then the new one answers the requests it held with 503. Those of the old
      // instance's listeners that can't bind beside the new one's wait until these have stopped.
      // @decision .agents/decisions/261226_221627-listener-handover.md#the-way-back
      const listenAgain = async (beside?: Instance) => {
        if (!switched || old === null || old.dead) return;
        try {
          await this.#listen(old, true, beside);
        } catch (relisten) {
          // What can't bind beside the new instance's listeners tries again once those are gone.
          if (beside !== undefined) return;
          // @decision .agents/decisions/261212_044259-log-entry-bounds.md#where-messages-are-cut
          const why = cutMessage(asRackError(relisten).message);
          this.#lose(slot, old, `did not listen again: ${why}`);
        }
      };
      if (neo !== undefined) await listenAgain(neo);
      // One that blocks its thread doesn't answer, and clients wait meanwhile.
      const within = Math.min(LAST_ANSWERS_MS, this.#hookTimeout);
      const quiet = neo && (await this.#unlisten(neo, 1012, { within, late: switched }));
      // A new instance that crashed, or didn't confirm the stop, holds its ports until its thread
      // has stopped.
      const holding = quiet === undefined || neo?.dead === true;
      // The new instance goes at once, but the wait for its thread comes after the old instance
      // serves again, so that a stuck new instance doesn't keep the old one waiting. Only when a
      // listener of the old one can't bind meanwhile does that wait come first.
      const neoStopped = neo === undefined ? Promise.resolve(true) : this.#end(neo, slot.name);
      if (switched && old !== null && !old.dead && silent(old)) {
        if (holding) await neoStopped;
        await listenAgain();
      }
      const failure = asRackError(error);
      // An old instance that began to deactivate activates again, which also has it arm its
      // watchdogs again. One that doesn't can't keep serving.
      // @decision .agents/decisions/261117_185131-ending-instances.md#failed-hot-swaps
      if (old !== null && !old.dead && deactivating) {
        try {
          await old.hook("activate", this.#hookTimeout);
          old.active = true;
        } catch (reactivation) {
          // The line, the error with which the slot faults, and the calls in flight share this
          // text, which holds at most 16,384 characters of the device's message.
          // @decision .agents/decisions/261212_044259-log-entry-bounds.md#where-messages-are-cut
          const why = cutMessage(asRackError(reactivation).message);
          this.#lose(slot, old, `did not activate again: ${why}`);
        }
      }
      if (old !== null) slot.state = old.dead ? "resetting" : "degraded";
      if (slot.held) await this.#backplane.release(slot);
      await neoStopped;
      slot.busy = false;
      const reported = this.#swapFailed(slot.name, "swap", from, firmware.hash, failure, slot);
      if (old === null && !waited) slot.state = "faulted";
      else if (old === null || old.dead) this.#recover(slot);
      throw reported;
    }
    // Requests are make-before-break: the routes switch to the new instance in one step.
    // @decision .agents/decisions/261112_035943-hot-swap.md#the-swap-sequence
    this.#keepGoodRun(slot);
    // @decision .agents/decisions/261224_055131-starting-once-providers-run.md#after-a-crash
    for (const user of this.#slots.values()) {
      if (this.#portless(user).includes(slot)) user.ported = performance.now();
    }
    fill(slot, neo);
    slot.form = neo.form;
    slot.config = neo.config;
    slot.firmware = firmware;
    slot.fru = neo.fru as Fru;
    slot.model = slot.fru.model;
    slot.height = slot.fru.height;
    slot.wiring = neo.wiring;
    slot.source = source;
    slot.state = "online";
    slot.error = undefined;
    slot.crashes = [];
    // From now on, since a crash of theirs can come before the old instance has ended.
    this.#bind(slot.name);
    await this.#backplane.install(slot, neo, old);
    if (!neo.dead) this.#powered(neo);
    this.#logHandover(slot.name, handover, from, firmware.hash);
    // The calls and requests in flight at the old one can take as long as `drainTimeout`, for which
    // the device doesn't stay down when the new one crashes meanwhile.
    // @decision .agents/decisions/261227_041229-crash-after-hot-swap.md#starting-again-beside-the-old-instance
    if (old !== null) {
      const ended = this.#retire(old, markers).then(() => {
        slot.retiring = undefined;
      });
      slot.retiring = { old, ended, beside: false };
    }
    await Promise.race([slot.retiring?.ended, neo.closed]);
    slot.busy = false;
    this.#emit({
      type: "swap",
      device: slot.name,
      action: "swap",
      mode: "hot",
      from,
      to: firmware.hash,
    });
    this.#log("info", `${slot.name} swapped`, { from, to: firmware.hash });
    // A crash while the slot was busy was counted but not reset; the reset starts now.
    // @decision .agents/decisions/261115_222025-p0-api-details.md#resets
    if (neo.dead && slot.installed === null) this.#recover(slot);
    // What comes next in the queue finds the old one gone.
    await slot.retiring?.ended;
  }

  /**
   * Ends the old instance of a hot swap that doesn't answer, or that can't go back into service. It
   * goes the way of a watchdog's bite, unless it has ended already.
   *
   * @param why What the instance did, or didn't do, for the log, and for the error of the fault
   *   and of the calls in flight.
   * @decision .agents/decisions/261227_210334-hot-swaps-of-hung-devices.md#when-the-old-instance-of-a-hot-swap-is-gone
   */
  #lose(slot: Slot, old: Instance, why: string): void {
    if (old.dead) return;
    const fault = new RackError("RACK_DEVICE_FAULT", `${slot.name}: the old instance ${why}`);
    this.#log("error", `${slot.name}: the old instance ${why}`, { firmware: old.firmware.hash });
    this.#takeOut(slot, old, fault.message);
    void this.#end(old, slot.name);
    this.#crashed(slot, old, reportedOf(fault));
  }

  /**
   * Takes the state of the old instance of a hot swap once it has finished its calls. When it takes
   * too long for either, whether it still answers the rack tells one that is busy, or that waits
   * for something, from one that hangs, which the rack ends.
   *
   * @param markers The hold markers behind which no more calls come to it.
   * @returns The state and the firmware it came from, or `undefined` when the instance is gone.
   * @throws RackError when it takes too long and still answers, or when its `snapshot` fails: it
   *   can go back into service, with its state.
   * @decision .agents/decisions/261227_210334-hot-swaps-of-hung-devices.md#when-the-old-instance-of-a-hot-swap-is-gone
   */
  async #takeState(
    slot: Slot,
    old: Instance,
    markers: Marker[],
  ): Promise<{ state: unknown; from: string } | undefined> {
    let failure: unknown;
    if (await this.#backplane.drain(old, markers, this.#drainTimeout)) {
      try {
        const state = await old.hook("snapshot", this.#hookTimeout);
        return { state, from: old.firmware.hash };
      } catch (error) {
        if (old.dead) return undefined;
        if (!timedOut(error)) throw error;
        failure = error;
      }
    } else {
      failure = new RackError(
        "RACK_SWAP_REJECTED",
        `${slot.name}: in-flight calls and waiting events did not finish within ${this.#drainTimeout} ms of the state handover`,
      );
    }
    const answers = await old.metrics(this.#hookTimeout).then(
      () => true,
      (error: unknown) => !timedOut(error),
    );
    if (old.dead) return undefined;
    if (answers) throw failure;
    this.#lose(slot, old, "stopped answering in the state handover");
    return undefined;
  }

  /**
   * Says that the old instance of a device which hands its state over ended before it did.
   *
   * @decision .agents/decisions/261227_210334-hot-swaps-of-hung-devices.md#what-an-operator-sees
   */
  #startsWithoutState(device: string): void {
    this.#log("warn", `${device}: the new instance starts without the old one's state`);
  }

  /**
   * Logs what a hot swap did to the device's listeners: `listener handed over` for each address
   * that both instances listen on, `listening` for one only the new instance has, and `listener
   * closed` for one only the old instance had.
   *
   * @decision .agents/decisions/261118_070617-panels-as-devices.md#observation
   */
  #logHandover(
    device: string,
    handover: { bound: string[]; stopped: string[] } | undefined,
    from: string | null,
    to: string,
  ): void {
    if (handover === undefined) return;
    const { bound, stopped } = handover;
    for (const url of bound) {
      if (stopped.includes(url))
        this.#log("info", "listener handed over", { url, from, to }, device);
      else this.#log("info", "listening", { url }, device);
    }
    for (const url of stopped) {
      if (!bound.includes(url)) this.#log("info", "listener closed", { url }, device);
    }
  }

  async #plug(u: number, spec: SlotSpec): Promise<void> {
    this.#requireRunning();
    try {
      this.#requireHandPlaced();
    } catch (error) {
      throw this.#swapFailed(
        String(spec?.name ?? spec?.source),
        "plug",
        null,
        null,
        asRackError(error),
      );
    }
    if (!isSlotSpec(spec)) {
      throw new RackError("RACK_MANIFEST", "plug() requires a spec created by slot()");
    }
    // Any object can carry the brand, so the form is checked again, as rack() checks it.
    // @decision .agents/decisions/261210_082430-chassis-form.md#declaring-the-form
    try {
      checkForm(spec.form);
    } catch (error) {
      throw new RackError("RACK_MANIFEST", `plug(): ${asRackError(error).message}`);
    }
    const source = resolveSource(spec.source, this.#baseDir);
    const label = spec.name ?? source;
    // The spec gives the file its form, whatever becomes of the plug: a swap can name the file.
    await this.#give(label, spec.form ?? "sled", source);
    if (!Number.isInteger(u) || u < 1 || u > this.#manifest.size) {
      throw new RackError("RACK_MANIFEST", `slot ${u} is outside 1..${this.#manifest.size}`);
    }
    let firmware: Firmware;
    try {
      firmware = await this.#build(source);
    } catch (error) {
      const failure = new RackError("RACK_SWAP_REJECTED", messageOf(error));
      throw this.#swapFailed(label, "plug", null, null, failure);
    }
    await this.#plugSlot(u, spec, firmware, label);
  }

  /**
   * Boots, wires, powers on, and installs a new device at slot `u`, in the form of its spec. The
   * rack keeps that form with the firmware, also when the plug fails, since the history then names
   * the firmware, which a rollback of a later device of this name can start.
   *
   * @param kind `form` is the form in which the device starts when its spec's isn't, such as for a
   *   copy that gets the firmware and the form that another instance runs.
   */
  async #plugSlot(
    u: number,
    spec: SlotSpec,
    firmware: Firmware,
    label: string,
    kind: Pick<Booted, "hotplug" | "owner"> & { form?: Form | undefined } = {},
  ): Promise<void> {
    const declared = {
      form: spec.form ?? "sled",
      config: spec.config,
      source: resolveSource(spec.source, this.#baseDir),
    };
    const { hotplug, owner, form = declared.form } = kind;
    let instance: Instance | undefined;
    try {
      instance = await this.#boot(firmware, spec.name, u, spec.config, "RACK_SWAP_REJECTED", form);
      const fru = instance.fru as Fru;
      checkDeviceName(fru.name);
      if (this.#slots.has(fru.name)) {
        throw new RackError("RACK_MANIFEST", `a device named ${fru.name} is already in the rack`);
      }
      await this.#give(fru.name, form, firmware.source, firmware.hash);
      this.#checkPlace({ name: fru.name, u, height: fru.height });
      const { config } = spec;
      instance.wiring = this.#wire({ name: fru.name, u, fru, config, wiring: new Map() });
      const wired = [{ name: fru.name, fru, wiring: instance.wiring }];
      this.#checkFit(wired);
      await this.#backplane.connect(instance);
      await this.#powerOn(instance);
      this.#requireRunning();
      this.#checkFit(wired);
    } catch (error) {
      if (instance !== undefined) await this.#end(instance, instance.fru?.name ?? spec.name);
      const name = instance?.fru?.name ?? label;
      if (instance === undefined && !this.#slots.has(name)) {
        await this.#give(name, form, firmware.source, firmware.hash);
      }
      throw this.#swapFailed(name, "plug", null, firmware.hash, asRackError(error));
    }
    const slot = newSlot({ u, config: spec.config, firmware, instance, hotplug, owner, declared });
    slot.wiring = instance.wiring;
    slot.state = "online";
    this.#slots.set(slot.name, slot);
    await this.#backplane.install(slot, instance, null);
    if (!instance.dead) this.#powered(instance);
    this.#emit({
      type: "swap",
      device: slot.name,
      action: "plug",
      mode: "plug",
      from: null,
      to: firmware.hash,
    });
    this.#log("info", `${slot.name} plugged in at U${u}`, { firmware: firmware.hash });
  }

  async #unplug(name: string): Promise<void> {
    this.#requireRunning();
    try {
      this.#requireHandPlaced();
    } catch (error) {
      const from = this.#slots.get(name)?.installed?.firmware.hash ?? null;
      throw this.#swapFailed(name, "unplug", from, null, asRackError(error));
    }
    const slot = this.#slots.get(name);
    if (slot === undefined || slot.removed) {
      throw new RackError("RACK_NO_ROUTE", `no device named ${name}`);
    }
    const from = slot.installed?.firmware.hash ?? null;
    if (engaged(slot)) {
      const busy = new RackError("RACK_SWAP_REJECTED", `${name} is resetting; try again later`);
      throw this.#swapFailed(name, "unplug", from, null, busy);
    }
    const users = this.#usersOf(name);
    if (users.length > 0) {
      const inUse = new RackError(
        "RACK_SWAP_REJECTED",
        `${name} is still used by ${users.join(", ")}`,
      );
      throw this.#swapFailed(name, "unplug", from, null, inUse);
    }
    await this.#unplugSlot(slot, from);
  }

  /**
   * Retires a device that nothing uses any more and removes its slot, once no thread of the
   * device runs. While one is stuck, the device stays in the rack, `faulted`.
   *
   * @throws RackError `RACK_DEVICE_FAULT` when a thread of the device is stuck.
   * @decision .agents/decisions/261117_185131-ending-instances.md#stuck-threads
   */
  async #unplugSlot(slot: Slot, from: string | null): Promise<void> {
    const { name } = slot;
    const jammed = (stuck: Stuck): RackError => {
      slot.removed = false;
      slot.leaving = true;
      slot.busy = false;
      slot.state = "faulted";
      const failure = new RackError(
        "RACK_DEVICE_FAULT",
        `${name} stays in the rack: ${this.#stuckMessage(name, stuck)}`,
      );
      return this.#swapFailed(name, "unplug", from, null, failure, slot);
    };
    // Before a wait of its ends, so that a fallback which this cuts short leaves no record.
    slot.removed = true;
    slot.leaving = false;
    await this.#endWaits([slot]);
    const before = this.#stuckDevice(name);
    if (before !== undefined) throw jammed(before);
    slot.busy = true;
    // Every needs stop reaching the device first, and the calls in flight to it drain.
    // @decision .agents/decisions/261121_065823-hot-plug-directories.md#when-changes-apply
    await this.#syncEvery();
    const instance = slot.installed;
    slot.installed = null;
    // One that a reset or a fallback of the device is starting ends too, without another hook, and
    // the reset with it; no thread or process of the device runs once the unplug is done.
    // @decision .agents/decisions/261223_010700-where-devices-sit.md#during-a-change
    // @decision .agents/decisions/261117_185131-ending-instances.md#ending-an-instance
    for (const starting of this.#instances) {
      if (starting.slot === name && starting !== instance) void this.#end(starting, name);
    }
    if (instance !== null) await this.#retire(instance);
    await slot.reset;
    await this.#stopping(name);
    const stuck = this.#stuckDevice(name);
    if (stuck !== undefined) throw jammed(stuck);
    this.#dropSlot(name);
    this.#emit({ type: "swap", device: name, action: "unplug", mode: "unplug", from, to: null });
    this.#log("info", `${name} unplugged`);
  }

  // ---- Update safety ----

  /**
   * Replaces a device's firmware with an earlier one: by default the firmware before the
   * current one, undoing the newest update that changed its firmware to the current one,
   * together with its group.
   *
   * @decision .agents/decisions/261117_005743-fallback-rollback-and-history.md#active-rollback
   */
  async #rollback(name: string, to: string | undefined): Promise<ReloadResult[]> {
    this.#requireRunning();
    const slot = this.#slots.get(name);
    if (slot === undefined || slot.removed) {
      throw new RackError("RACK_NO_ROUTE", `no device named ${name}`);
    }
    const current = slot.firmware.hash;
    const reject = (message: string) =>
      this.#swapFailed(
        name,
        "swap",
        current,
        to ?? null,
        new RackError("RACK_SWAP_REJECTED", message),
        slot,
      );
    // An update that kept the firmware, such as a restart whose build came out the same or a
    // reload that changes only the configuration, isn't the one to undo: going back to its `from`
    // would change nothing.
    // @decision .agents/decisions/261211_025602-chassis-details.md#a-change-of-form
    const last = this.#history.findLast(
      (record) =>
        record.device === name &&
        record.ok &&
        record.to === current &&
        record.from !== null &&
        record.from !== record.to,
    );
    const target = to ?? last?.from ?? undefined;
    if (target === undefined || target === null)
      throw reject(`${name} has no earlier firmware to roll back to`);
    if (target === current) throw reject(`${name} already runs firmware ${target}`);
    // Undoing a group replacement takes the whole group back.
    const records =
      to === undefined && last?.group !== undefined
        ? this.#history.filter((record) => record.group === last.group && record.ok)
        : [{ device: name, from: target }];
    const members: Member[] = [];
    for (const record of records) {
      const member = this.#slots.get(record.device);
      const firmware = record.from === null ? undefined : this.#firmwares.get(record.from);
      if (member === undefined || member.removed) continue;
      if (firmware === undefined || !(await Bun.file(firmware.path).exists())) {
        throw reject(`firmware ${record.from} of ${record.device} is no longer kept`);
      }
      const form = await this.#formFor(member, firmware, false);
      const config = nextConfig(member, firmware.source);
      const fru = await this.#describeForSwap(firmware, config, form);
      // A rollback restores code only: the plan, with every need and its wire, stays as it runs.
      // Connectors may differ, as when a group undoes a contract change; the replacement checks them.
      const needs = (info: Fru) => Object.keys(info.needs).sort().join(",");
      if (needs(fru) !== needs(member.fru)) {
        throw reject(
          `firmware ${firmware.hash} of ${record.device} has other needs than the running plan`,
        );
      }
      members.push({
        slot: member,
        firmware,
        source: firmware.source,
        form,
        config,
        staysWired: true,
      });
    }
    const only = members[0] as Member;
    if (members.length === 1 && only.slot.fru.swap !== "cold") {
      const fru = await this.#describeForSwap(only.firmware, only.config, only.form);
      if (fru.swap !== "cold") {
        const from = only.slot.installed?.firmware.hash ?? null;
        await this.#swapSlot(only);
        return [{ device: name, from, to: only.firmware.hash, mode: "hot" }];
      }
    }
    const { results, error } = await this.#replaceAll(members, new Set());
    if (error !== undefined) throw error;
    return results;
  }

  /**
   * Starts a device again from its known-good firmware, fresh, after its new instance crashed on
   * probation; the slot reports `degraded`, with the crash as its error.
   *
   * @decision .agents/decisions/261117_005743-fallback-rollback-and-history.md#passive-fallback
   */
  async #fallBack(slot: Slot, crash: string): Promise<void> {
    const good = this.#knownGood.get(slot.name);
    const from = slot.firmware.hash;
    if (good === undefined || good.firmware.hash === from) {
      await this.#reset(slot);
      return;
    }
    const { firmware, ran } = good;
    const to = firmware.hash;
    this.#warnOfFallback(slot, from, to);
    slot.firmware = firmware;
    slot.source = firmware.source;
    slot.form = ran.form;
    slot.config = ran.config;
    // It can start without a provider without which the version that crashed didn't last.
    slot.startsServed = false;
    // What it gives, needs, and uses counts from now on, for an operation that runs beside it. So a
    // reload turns it like any other device, and it uses no port that this has just brought, and can
    // still lose, before.
    slot.fru = ran.fru;
    slot.wiring = this.#wireFallback(slot, ran.fru);
    this.#coming?.delete(slot.name);
    const installed = await this.#reset(slot, crash);
    const { error = crash } = slot;
    // Its ports can differ, which the every needs above it learn at once. Firmware with other
    // needs, ports, or height can also need another layout. A change that runs wires its devices
    // by the slots that it gave them, so the move waits for its end.
    await this.#syncEvery();
    void this.#serialize(() => this.#settle());
    if (installed) {
      this.#emit({
        type: "swap",
        device: slot.name,
        action: "swap",
        mode: "restart",
        from,
        to,
      });
      return;
    }
    // A fallback whose known-good firmware didn't start fails, and its record says why, as the
    // slot does. One that the rack's stop or the device's leaving cut short leaves none.
    // @decision .agents/decisions/261117_005743-fallback-rollback-and-history.md#update-history
    if (this.#phase !== "running" || gone(slot)) return;
    this.#emit({
      type: "swap",
      device: slot.name,
      action: "swap",
      mode: "restart",
      from,
      to,
      error,
    });
  }

  /** @param back The devices that go back with it, itself included. */
  #warnOfFallback(slot: Slot, from: string, to: string | undefined, back: readonly Slot[] = []) {
    const others = back.filter((member) => member !== slot).map(({ name }) => name);
    this.#log(
      "warn",
      `${slot.name} crashed on probation; falling back to its known-good firmware`,
      { from, to, ...(others.length > 0 ? { with: others } : {}) },
    );
  }

  /**
   * Keeps how a device runs its known-good firmware, if it runs that, before an update replaces its
   * instance or its wires, or as it crashes. What a device that is down is given is no run. The
   * firmware of the record stays, which can be an executable's packaged one, with the same hash.
   * While another device of its probation is still on trial, what their update gave it goes back with
   * that one, so the run before the update stays, but for the form, beside the wires that it had
   * last. So it does for an instance that a change has brought and that crashes before that change
   * has ended, since the devices of a group share their probation only from then on.
   *
   * @param instance The instance that runs, or that just crashed.
   * @decision .agents/decisions/261223_052414-configurations-that-ran.md#which-configuration-a-new-instance-gets
   */
  #keepGoodRun(slot: Slot, instance: Instance | null = slot.installed): void {
    const good = this.#knownGood.get(slot.name);
    if (instance === null || good?.firmware.hash !== instance.firmware.hash) return;
    const others = this.#probation.get(slot.name)?.group ?? [];
    const tried =
      (slot.busy && slot.state !== "swapping") ||
      others.some((other) => !gone(other) && !this.#runsKnownGood(other));
    const before = tried ? good.ran : undefined;
    good.ran = before === undefined ? ranAs(slot).ran : { ...before, form: slot.form };
    good.last = slot.wiring;
  }

  /**
   * The wires of a device that fell back, wherever its providers sit, since the devices move
   * after. Each need takes the first of these that provides its connector: what a patch or the
   * plan gives it, the wire that it has, the one that it had last with this firmware, the one that
   * it had before the update, and the only fixed device that provides the connector. One that is
   * faulted, or that crashed and waits for its own fallback, comes after all of these. None breaks
   * the rule of `own` needs, and a need that isn't `own` takes a copy of the device's only when
   * nothing else serves it. A need whose port the configuration names, by `patched()`, and no
   * entry of the manifest's for the need itself, takes the wire that it had with that configuration
   * alone, or the port that this names when it had none: another device with the same connector
   * isn't the one that it means. A need that nothing serves is left out.
   *
   * @param group The devices that fall back with it, with their FRUs, and the wires found so far.
   * @param lastResort Whether a need that none of the devices above serves takes the only one that
   *   provides its connector, or one of them that serves nobody now.
   * @param wiring The wires of the needs that keep theirs, to which it adds those of the others.
   * @decision .agents/decisions/261223_010700-where-devices-sit.md#wires
   * @decision .agents/decisions/261223_033214-contracts-that-move-between-devices.md#what-falls-back-together
   * @decision .agents/decisions/261223_052414-configurations-that-ran.md#which-configuration-a-new-instance-gets
   * @decision .agents/decisions/261116_233919-automatic-assembly.md#shared-and-own-needs
   */
  #fallbackWires(
    slot: Slot,
    fru: Fru,
    group: ReadonlyMap<string, Wired> = new Map(),
    lastResort = true,
    wiring = new Map<string, Wire>(),
  ): Map<string, Wire> {
    const others = [...this.#slots.values()].filter((other) => other !== slot && !gone(other));
    const runs = (other: Slot): Wired => group.get(other.name) ?? other;
    // Whether a need can't take a provider: an own need shares it with no other need.
    const taken = (provider: Slot, info: NeedInfo) =>
      [...usesOf({ fru, wiring }), ...others.flatMap((other) => this.#used(other, group))].some(
        (use) => use.provider === provider.name && (info.own || use.info.own),
      );
    const providerOf = ({ provider, port }: Wire, info: NeedInfo) =>
      others.find(
        (other) =>
          other.name === provider &&
          fits(runs(other).fru.provides[port], info) &&
          !taken(other, info),
      );
    const only = (info: NeedInfo): Wire[] => {
      const wires = others
        .filter(
          (other) =>
            !other.removed && !other.hotplug && other.owner === undefined && !taken(other, info),
        )
        .flatMap((other) =>
          portsFor(runs(other).fru, info).map((port) => ({ provider: other.name, port })),
        );
      return wires.length === 1 ? wires : [];
    };
    for (const [need, info] of Object.entries(fru.needs)) {
      if (info.every || wiring.has(need)) continue;
      const { given, had, named } = this.#wiresFor(slot, need, info);
      const alone = info.own || named;
      const known = [...given, ...had, ...(lastResort && !alone ? only(info) : [])].filter(
        (wire) => providerOf(wire, info) !== undefined,
      );
      const serving = known.filter((wire) => {
        const provider = providerOf(wire, info) as Slot;
        return group.has(provider.name) || !servesNobody(provider);
      });
      const wire =
        serving.find((wire) => alone || providerOf(wire, info)?.owner === undefined) ??
        serving[0] ??
        (lastResort ? known[0] : undefined);
      if (wire !== undefined) wiring.set(need, wire);
    }
    return wiring;
  }

  /**
   * The wires that {@link Rack.#fallbackWires} looks at for a need. One whose port the configuration
   * names has a single one.
   */
  #wiresFor(
    slot: Slot,
    need: string,
    info: NeedInfo,
  ): {
    /** What a patch or the plan gives it, and the wire that it has. */
    given: Wire[];
    /** What it had with the known-good firmware: last, and before the update. */
    had: Wire[];
    named: boolean;
  } {
    const { ran, last } = this.#knownGood.get(slot.name) ?? {};
    const patch = this.#patchFor(slot.name, need, info, slot.declared.config);
    const given = patch && wireTo(patch[1]);
    const before = ran?.wiring.get(need);
    const found = (...wires: (Wire | undefined)[]) => wires.filter((wire) => wire !== undefined);
    const port = this.#namedFor(slot.name, need, info);
    if (port === undefined) {
      const wires = {
        given: found(given, slot.wiring.get(need)),
        had: found(last?.get(need), before),
      };
      return { ...wires, named: false };
    }
    // The plan's wire, the crashed firmware's, and the one from before the update can be those of
    // another configuration, which named another port.
    const same = ran?.fru.needs[need]?.patched === port ? before : undefined;
    return { given: [], had: [same ?? wireTo(port)], named: true };
  }

  /**
   * What the needs of a device's known-good firmware can use, by {@link Rack.#wiresFor}, what they
   * had with it first.
   */
  #goodUses(slot: Slot): Use[] {
    const { ran } = this.#knownGood.get(slot.name) ?? {};
    return Object.entries(ran?.fru.needs ?? {}).flatMap(([need, info]) => {
      if (info.every) return [];
      const { given, had } = this.#wiresFor(slot, need, info);
      return [...had, ...given].map((wire) => ({ ...wire, need, info }));
    });
  }

  /** Wires a device that falls back by {@link Rack.#fallbackWires}, and warns of what it lacks. */
  #wireFallback(slot: Slot, fru: Fru, group?: ReadonlyMap<string, Wired>): Map<string, Wire> {
    const wiring = this.#fallbackWires(slot, fru, group);
    for (const [need, info] of Object.entries(fru.needs)) {
      if (info.every || wiring.has(need)) continue;
      this.#log(
        "warn",
        `${slot.name} fell back without a provider for ${slot.name}.${need} (${info.id})`,
      );
      slot.lacks.add(need);
    }
    return wiring;
  }

  /**
   * The devices that go back to their known-good firmware with one that crashed, so that each finds
   * there what it needs: each that uses a port which the known-good firmware of one that goes back
   * lacks, and, for each need of these which none of its wires serves as the devices run then, the
   * first of {@link Rack.#goodUses} whose known-good firmware does.
   *
   * One to which the update gave nothing new runs on, and one that is faulted stays down, so that
   * its start can't fail the fallback of the others. What they need comes back all the same, unless
   * it is new firmware that is faulted, and they turn to it after.
   *
   * @param probation The devices on probation with it.
   * @decision .agents/decisions/261223_033214-contracts-that-move-between-devices.md#what-falls-back-together
   */
  #goingBack(crashed: Slot, probation: readonly Slot[]): readonly Slot[] {
    const ranOf = ({ name }: Slot) => (this.#knownGood.get(name) as KnownGood).ran;
    const down = (slot: Slot) => slot !== crashed && slot.state === "faulted";
    const stays = (slot: Slot) => down(slot) || !this.#hasNew(slot);
    const group = probation.filter((slot) => !down(slot) || this.#runsKnownGood(slot));
    const reached = new Set<Slot>();
    const back = new Map<string, Wired>();
    for (let next: Slot | undefined = crashed; next !== undefined; ) {
      reached.add(next);
      if (!stays(next)) back.set(next.name, { name: next.name, ...ranOf(next) });
      const others = group.filter((slot) => !reached.has(slot));
      const loses = (slot: Slot) =>
        this.#used(slot).some(({ info, provider, port }) => {
          const given = back.get(provider)?.fru.provides;
          return given !== undefined && !fits(given[port], info);
        });
      // Without the last resort, so that a device's own provider comes back before it turns to one
      // that it never used.
      const lost = [...reached].flatMap((slot) => {
        const fru = back.get(slot.name)?.fru;
        const found =
          fru === undefined
            ? this.#fallbackWires(slot, slot.fru, back, false, this.#kept(slot, back))
            : this.#fallbackWires(slot, fru, back, false);
        return this.#goodUses(slot).filter(({ need }) => !found.has(need));
      });
      // By any port, since its provider can have renamed that while the device was down. One that
      // runs its known-good firmware has nothing to go back to.
      const giver = ({ provider, info }: Use) =>
        others.find(
          (slot) =>
            slot.name === provider &&
            !this.#runsKnownGood(slot) &&
            portsFor(ranOf(slot).fru, info).length > 0,
        );
      next = others.find(loses) ?? lost.map(giver).find((slot) => slot !== undefined);
    }
    return [...reached].filter((slot) => back.has(slot.name));
  }

  /**
   * Takes a device that crashed on probation back to its known-good firmware, with the devices
   * that go back with it, or as one that was replaced alone when none does. The operations that
   * were ahead of it come first: when one of them brought the crashed device other firmware, or
   * took it out of the rack, there is nothing left to fall back from.
   *
   * @param from The hash of the firmware that crashed.
   */
  async #fallBackGroup(slot: Slot, from: string, crash: string): Promise<void> {
    // Another of them may still end after a watchdog's bite, or reset from its known-good firmware.
    await this.#untilQuiet(this.#probationOf(slot)?.group ?? []);
    if (slot.removed) return;
    const probation = this.#probationOf(slot);
    if (probation === undefined || slot.fellBack) {
      // The fallback after the crash of another of them came first, and failed.
      if (slot.installed === null && !slot.busy) this.#recover(slot);
      return;
    }
    if (slot.firmware.hash !== from) return;
    // An operation that came first can have started the firmware that crashed again. While that
    // instance ends, the end of their probation would make this firmware known-good.
    probation.timer?.clear();
    const back = this.#goingBack(
      slot,
      probation.group.filter((member) => !gone(member)),
    );
    // The others keep their new firmware, on a probation without these, which starts again: only
    // once these have gone back, so that one of the others which crashes meanwhile waits for them.
    // Their timer, or the fallback of a device beside them, can have replaced the present one by
    // then. Those that use what only an other's new firmware gives go back with that one too.
    const keepOthers = () => {
      const present = this.#probation.get(slot.name) ?? probation;
      this.#endProbation(present);
      const others = present.group.filter((member) => !back.includes(member));
      this.#startProbation(others.map(({ name }) => name));
    };
    const context = { cause: "fallback" as const, started: Date.now(), crash };
    if (back.length === 1) {
      // An operation that came first can have started it again, from the firmware that crashed. That
      // instance ends as for a restart, so that no two of a device run.
      // @decision .agents/decisions/261117_185131-ending-instances.md#ending-an-instance
      if (slot.installed !== null) {
        slot.busy = true;
        slot.state = "resetting";
        await this.#stopForReplacement(slot, false);
        await this.#backplane.release(slot);
      }
      void updates.run(context, () => this.#fallBack(slot, crash));
      // After its reset, which began at once, and not after the rest of the fallback, during which
      // an operation can bring the device newer firmware.
      void slot.reset?.then(() => {
        keepOthers();
        this.#bind(slot.name);
      });
      return;
    }
    this.#warnOfFallback(slot, from, this.#knownGood.get(slot.name)?.firmware.hash, back);
    const members: Member[] = [];
    for (const member of back) {
      // @decision .agents/decisions/261117_005743-fallback-rollback-and-history.md#passive-fallback
      member.fellBack = true;
      const good = this.#knownGood.get(member.name);
      if (member.removed || good === undefined) continue;
      const { firmware, ran } = good;
      const { form, config } = ran;
      members.push({ slot: member, firmware, source: firmware.source, form, config });
    }
    try {
      await updates.run(context, () =>
        this.#replaceCold(members, new Set([slot.name]), { device: slot.name, error: crash }),
      );
    } catch (error) {
      this.#log("error", "the group did not fall back to its known-good firmware", {
        error: reportedError(error),
      });
      this.#startProbation(back.map(({ name }) => name));
      if (slot.installed === null && !slot.busy) this.#recover(slot);
      return;
    }
    keepOthers();
    for (const { name } of back) this.#bind(name);
  }

  /**
   * Puts the devices of a successful update on probation. Those that were on probation together
   * with one of them start it again with them: devices that a contract change replaced together
   * fall back together until all of them have proved themselves, also when one is updated again
   * meanwhile. With probation off, their firmware is known-good at once.
   *
   * @decision .agents/decisions/261117_005743-fallback-rollback-and-history.md#passive-fallback
   */
  #startProbation(names: readonly string[]): void {
    const devices = new Set<Slot>();
    for (const name of names) {
      const slot = this.#slots.get(name);
      if (slot === undefined) continue;
      const probation = this.#probation.get(name);
      for (const device of [slot, ...(probation?.group ?? [])]) {
        if (!gone(device)) devices.add(device);
      }
      if (probation !== undefined) this.#endProbation(probation);
    }
    const group = [...devices];
    const tried = new Map<Slot, string>();
    for (const slot of group) {
      if (this.#runsKnownGood(slot)) continue;
      if (this.#probationMs === 0) this.#knownGood.set(slot.name, ranAs(slot));
      else tried.set(slot, slot.firmware.hash);
    }
    if (tried.size === 0) return;
    // A probation longer than a timer can wait, such as 30 days, lasts its whole length.
    // @decision .agents/decisions/261210_222347-long-timeouts.md#where-the-rack-uses-it
    const timer = armTimer(this.#probationMs, () => {
      if (this.#phase !== "running") return;
      const left = [...tried].filter(([slot]) => !gone(slot));
      // While one of them is down, or already runs firmware newer than this probation, none has
      // proved itself.
      const proved = ([slot, hash]: [Slot, string]) =>
        slot.installed !== null && slot.firmware.hash === hash;
      if (left.every(proved)) {
        for (const [slot] of left) this.#knownGood.set(slot.name, ranAs(slot));
        this.#endProbation(probation);
      } else {
        this.#startProbation(left.map(([slot]) => slot.name));
      }
    });
    timer?.unref();
    const probation: Probation = { until: Date.now() + this.#probationMs, timer, group };
    for (const slot of group) {
      this.#probation.set(slot.name, probation);
      this.#keepGoodRun(slot);
    }
  }

  /**
   * The devices on probation that can fall back only together with a device, since a contract
   * between them changed while each was replaced on its own: of a port that one of the two uses, or
   * would go back to by {@link Rack.#goodUses}, the other's firmware of now gives it, or its
   * known-good one does, and not both.
   *
   * @decision .agents/decisions/261223_033214-contracts-that-move-between-devices.md#what-falls-back-together
   */
  #boundTo(name: string): string[] {
    const changed = (user: Slot, provider: Slot) => {
      const now = provider.fru.provides;
      const before = this.#knownGood.get(provider.name)?.ran.fru.provides;
      return [...usesOf(user), ...this.#goodUses(user)].some(
        (use) =>
          use.provider === provider.name &&
          fits(now[use.port], use.info) !== fits(before?.[use.port], use.info),
      );
    };
    const slot = this.#slots.get(name);
    return [...this.#probation.keys()].filter((key) => {
      const other = this.#slots.get(key);
      if (slot === undefined || other === undefined || other === slot) return false;
      return changed(slot, other) || changed(other, slot);
    });
  }

  /** Has a device share the probation of those with which alone it can fall back. */
  #bind(name: string): void {
    const bound = this.#boundTo(name);
    if (bound.length > 0) this.#startProbation([name, ...bound]);
  }

  /** Whether an update gave a device firmware, or a configuration, that a fallback takes back. */
  #hasNew(slot: Slot): boolean {
    const { ran } = this.#knownGood.get(slot.name) ?? {};
    return !this.#runsKnownGood(slot) || !sameConfig(ran?.config, slot.config);
  }

  #runsKnownGood(slot: Slot): boolean {
    return this.#knownGood.get(slot.name)?.firmware.hash === slot.firmware.hash;
  }

  /** The probation of a device. One that runs its known-good firmware needs none. */
  #probationOf(slot: Slot): Probation | undefined {
    return this.#runsKnownGood(slot) ? undefined : this.#probation.get(slot.name);
  }

  #endProbation(probation: Probation): void {
    probation.timer?.clear();
    for (const { name } of probation.group) {
      if (this.#probation.get(name) === probation) this.#probation.delete(name);
    }
  }

  /**
   * Deletes the bundles this rack built that nothing needs: no instance, no slot, no known-good
   * firmware, and no kept record. Bundles that other racks built are never touched.
   *
   * @decision .agents/decisions/261117_005743-fallback-rollback-and-history.md#update-history
   */
  async #collectGarbage(): Promise<void> {
    const keep = new Set<string>();
    for (const instance of this.#instances) keep.add(instance.firmware.hash);
    for (const slot of this.#slots.values()) keep.add(slot.firmware.hash);
    for (const { firmware } of this.#knownGood.values()) keep.add(firmware.hash);
    for (const record of this.#history) {
      if (record.from !== null) keep.add(record.from);
      if (record.to !== null) keep.add(record.to);
    }
    // A device that left the rack may come back under its name, and then be rolled back, so the
    // forms of its firmware stay while the history names it.
    const named = new Set(this.#history.map(({ device }) => device));
    this.#forms.keep((device) => this.#slots.has(device) || named.has(device), keep);
    // A file that kept firmware lists stays, such as one that two versions of a device import.
    const kept = new Set<string>();
    for (const firmware of this.#built.values()) {
      if (keep.has(firmware.hash)) for (const file of filesOf(firmware)) kept.add(file);
    }
    for (const [path, firmware] of this.#built) {
      if (keep.has(firmware.hash)) continue;
      this.#built.delete(path);
      if (this.#firmwares.get(firmware.hash) === firmware) this.#firmwares.delete(firmware.hash);
      for (const key of this.#described.keys()) {
        if (key === firmware.hash || key.startsWith(`${firmware.hash} `))
          this.#described.delete(key);
      }
      for (const file of filesOf(firmware)) {
        if (kept.has(file)) continue;
        await unlink(file).catch(() => {
          // Already gone, for example removed with .rack/; there is nothing left to delete.
        });
      }
    }
  }

  /**
   * Deletes the firmware that earlier runs and `rack plan` left in `.rack/firmware/`, which this
   * rack doesn't need. It runs once the rack holds its base directory's management endpoint, which
   * no other rack holds at once, so that no other rack uses that firmware.
   *
   * @decision .agents/decisions/261122_011655-security-review-fixes.md#code-loading-and-the-files-the-rack-writes
   */
  async #sweepFirmware(): Promise<void> {
    const keep = new Set<string>();
    for (const firmware of [...this.#built.values(), ...this.#firmwares.values()]) {
      for (const file of filesOf(firmware)) keep.add(file);
    }
    const deleted = await sweepFirmware(this.#baseDir, keep, this.#begun, alive);
    if (deleted > 0) this.#log("info", "firmware that nothing needs deleted", { files: deleted });
  }

  /** Records a swap event in the history, and puts a successful update on probation. */
  #record(event: Extract<Emitted, { type: "swap" }>, group?: GroupKey): void {
    const context = updates.getStore();
    const record: KeptRecord = {
      seq: ++this.#seq,
      time: context?.started ?? Date.now(),
      device: event.device,
      mode: event.mode,
      cause:
        context?.cause ??
        (event.mode === "plug" || event.mode === "unplug" ? event.mode : "reload"),
      from: event.from,
      to: event.to,
      ok: event.error === undefined,
    };
    // A fallback succeeds, and its record keeps the crash that caused it.
    const error = event.error ?? (context?.cause === "fallback" ? context.crash : undefined);
    if (error !== undefined) record.error = error;
    if (group !== undefined) {
      group.seq ??= record.seq;
      record.group = group.seq;
    }
    this.#history.push(record);
    if (this.#history.length > this.#historyLimit) this.#history.shift();
    if (event.mode === "unplug") {
      // Those that would have fallen back with it stay on probation without it. One whose unplug
      // failed stays in the rack, and on its probation.
      if (record.ok) {
        this.#probation.delete(event.device);
        this.#knownGood.delete(event.device);
      }
    } else if (event.mode === "plug" && record.ok) {
      const slot = this.#slots.get(event.device);
      if (slot !== undefined) this.#knownGood.set(event.device, ranAs(slot));
    } else if (record.ok && record.cause !== "fallback") {
      const slot = this.#slots.get(event.device);
      if (slot !== undefined) slot.fellBack = false;
      this.#startProbation(group?.devices ?? [event.device]);
    }
  }

  // ---- Instances ----

  /**
   * Starts a Worker for a firmware and boots it. No instance of a device starts while a thread
   * of an earlier one may still run: the rack waits for the threads it is ending, and refuses
   * while one is stuck.
   *
   * @param name The device's name; `undefined` when the firmware's FRU data names it.
   * @throws RackError `RACK_SWAP_REJECTED` while a thread of the device, or of the firmware
   *   loaded without a name, is stuck; `code`, or `RACK_INVALID_CONFIG`, when the boot fails.
   */
  async #boot(
    firmware: Firmware,
    name: string | undefined,
    u: number,
    config: unknown,
    code: "RACK_MANIFEST" | "RACK_SWAP_REJECTED",
    form: Form,
  ): Promise<Instance> {
    // @decision .agents/decisions/261117_185131-ending-instances.md#stuck-threads
    if (name !== undefined) await this.#stopping(name);
    const stuck =
      (name === undefined ? undefined : this.#stuckDevice(name)) ??
      this.#stuckFirmware(firmware.hash);
    if (stuck !== undefined) {
      throw new RackError("RACK_SWAP_REJECTED", this.#stuckMessage(name ?? firmware.source, stuck));
    }
    this.#noteForm(form);
    const instance = new Instance(firmware, name ?? firmware.source, this, form);
    this.#instances.add(instance);
    try {
      await instance.boot({
        name,
        u,
        config,
        baseDir: this.#baseDir,
        callTimeout: this.#callTimeout,
        watchdog: this.#watchdog,
        queueLimit: this.#queueLimit,
        logLimit: this.#logLimit,
        timeout: this.#hookTimeout,
      });
      return instance;
    } catch (error) {
      await this.#end(instance, name);
      const failure = asRackError(error);
      if (failure.code === "RACK_INVALID_CONFIG") throw failure;
      // The device's message is cut before it is searched and joined into the message of the
      // error that wraps it, whose cause keeps the device's code, whole message, and data.
      // @decision .agents/decisions/261212_044259-log-entry-bounds.md#where-messages-are-cut
      const message = cutMessage(failure.message);
      const why = explainMissingPackage(message, firmware, this.#baseDir);
      // The error that the operation throws keeps the device's data whole; the reports hold the
      // reported form of this wrapping error.
      // @decision .agents/decisions/261210_222701-error-data-in-reports.md#errors-thrown-to-callers
      throw new RackError(code, `${namingFile(firmware.source, message)}${why}`, {
        cause: toWireError(failure),
      });
    }
  }

  /** Records the form that the manifest, or the spec of a plug, gives a device with its code. */
  async #give(device: string, form: Form, source: string, hash?: string): Promise<void> {
    this.#forms.give(device, form, await pathsOf(source), hash);
  }

  /**
   * The form in which a firmware starts when the manifest or an operator asks for it, as at a
   * reload, a swap, a restart, or a rollback. What the rack brings back on its own starts as it
   * ran: in the form of the slot, or at a fallback in the one of {@link KnownGood}.
   *
   * @param built Whether the firmware is just built from its file, and not one of the history.
   * @decision .agents/decisions/261222_235822-new-instances-in-the-declared-form.md#which-form-a-new-instance-starts-in
   */
  async #formFor(
    { name, declared }: Slot,
    { source, hash }: Firmware,
    built = true,
  ): Promise<Form> {
    const file = declared.source === undefined ? undefined : await pathsOf(declared.source);
    const own = { form: declared.form, file };
    return this.#forms.choose(name, own, await pathsOf(source), hash, built);
  }

  /** Powers an instance on, and puts its listeners into service once `activate` succeeded. */
  async #powerOn(instance: Instance): Promise<void> {
    await this.#powerOnHook(instance);
    instance.poweredOn = true;
    await instance.hook("selfTest", this.#hookTimeout);
    await instance.hook("activate", this.#hookTimeout);
    instance.active = true;
    await this.#listen(instance);
  }

  /**
   * Runs the hooks that power an instance down: `deactivate` when it is active, a drain of its
   * calls, `snapshot` when asked, and `powerOff`. A hook that the instance doesn't answer within
   * `hookTimeout` is its last: its calls fail with `RACK_DEVICE_FAULT`, and the rest is skipped.
   *
   * @param markers Hold markers of the switch that retired the instance; calls sent before
   *   them still reach it and must finish first.
   * @param takeSnapshot A new instance takes the snapshot. When this one ends before it is asked
   *   for one, the log warns that the new one starts without its state.
   * @param streams The drain waits for the instance's open streams too: it retires, or the rack
   *   stops. A drain that holds calls for a replacement waits for results only.
   * @returns The snapshot and the firmware it came from, when one was asked for and taken.
   * @decision .agents/decisions/261117_185131-ending-instances.md#ending-an-instance
   * @decision .agents/decisions/261118_071155-backplane-streams.md#swaps-and-resets
   */
  async #powerDown(
    instance: Instance,
    markers: Marker[],
    takeSnapshot = false,
    streams = false,
  ): Promise<{ state: unknown; from: string } | undefined> {
    const handsOver = takeSnapshot && instance.fru?.snapshot === true;
    const lost = () => {
      if (handsOver) this.#startsWithoutState(instance.slot);
      return undefined;
    };
    if (instance.dead) return lost();
    // An unplug and stop() take the listeners out of service as the power-down starts; after a
    // hot swap or for a cold replacement, they are out already.
    // @decision .agents/decisions/261118_070617-panels-as-devices.md#when-listeners-listen
    await this.#unlisten(instance, 1001, { log: true });
    const silent = () =>
      this.#backplane.fail(
        instance,
        "RACK_DEVICE_FAULT",
        `${instance.slot} stopped answering while it powered off`,
      );
    const answered = !instance.active || (await this.#bestEffort(instance, "deactivate"));
    instance.active = false;
    if (!answered) {
      silent();
      return lost();
    }
    if (!(await this.#backplane.drain(instance, markers, this.#drainTimeout, streams))) {
      this.#backplane.fail(
        instance,
        "RACK_LINK_DOWN",
        `${instance.slot} was powered off before the call finished`,
      );
    }
    if (instance.dead) return lost();
    let saved: { state: unknown; from: string } | undefined;
    if (handsOver) {
      try {
        const state = await instance.hook("snapshot", this.#hookTimeout);
        saved = { state, from: instance.firmware.hash };
      } catch (error) {
        this.#log(
          "error",
          `${instance.slot}: snapshot failed; the new instance starts without it`,
          {
            error: reportedError(error),
          },
        );
        if (timedOut(error)) {
          silent();
          return undefined;
        }
      }
    }
    if (instance.poweredOn && !instance.dead) await this.#bestEffort(instance, "powerOff");
    return saved;
  }

  /**
   * Powers an instance down and ends it.
   *
   * @param markers As for {@link #powerDown}.
   * @returns Whether its thread stopped within `hookTimeout`.
   */
  async #retire(instance: Instance, markers: Marker[] = []): Promise<boolean> {
    const wasAlive = !instance.dead;
    await this.#powerDown(instance, markers, false, true);
    const stopped = this.#end(instance, instance.slot);
    if (wasAlive) this.#poweredOff(instance);
    return stopped;
  }

  /**
   * Ends an instance: terminates its Worker and waits for the thread to stop, up to
   * `hookTimeout`. A thread that hasn't stopped by then is stuck, and the rack keeps a record
   * of it until it stops. Every path that ends an instance goes through here.
   *
   * @param device The device the instance belongs to; `undefined` for a Worker that loaded
   *   firmware without a name.
   * @returns Whether the thread stopped in time.
   * @decision .agents/decisions/261117_185131-ending-instances.md#ending-an-instance
   */
  #end(instance: Instance, device: string | undefined): Promise<boolean> {
    const ending = this.#ending.get(instance);
    if (ending !== undefined) return ending.done;
    if (this.#stuck.has(instance)) return Promise.resolve(false);
    const done = instance.end(this.#hookTimeout).then((stopped) => {
      this.#ending.delete(instance);
      if (!stopped) this.#addStuck(instance, device);
      return stopped;
    });
    this.#ending.set(instance, { device, done });
    return done;
  }

  /** Waits until the rack ends no thread of the device any more: each stopped, or is stuck. */
  async #stopping(device: string): Promise<void> {
    const pending = [...this.#ending.values()].filter((ending) => ending.device === device);
    await Promise.all(pending.map((ending) => ending.done));
  }

  /**
   * Records a stuck thread and reports it, then forgets it once the thread stops.
   *
   * @decision .agents/decisions/261117_185131-ending-instances.md#stuck-threads
   */
  #addStuck(instance: Instance, device: string | undefined): void {
    const stuck: Stuck = {
      device,
      form: instance.form,
      firmware: instance.firmware.hash,
      since: instance.terminatedAt ?? Date.now(),
    };
    if (instance.pid !== undefined) stuck.pid = instance.pid;
    this.#stuck.set(instance, stuck);
    const what = device ?? instance.firmware.source;
    let message: string;
    if (stuck.form === "chassis") {
      // A chassis instance's child, or a process of its group, outlived its kill; the entry names
      // its id, by which an operator ends it.
      // @decision .agents/decisions/261211_025602-chassis-details.md#stuck-instances
      message = `${what}: ${processOf(stuck)} of firmware ${stuck.firmware}, or a process of its group, did not end within ${this.#hookTimeout} ms of the end of its instance; it is stuck`;
      const blocks =
        device === undefined
          ? "The rack doesn't load this firmware again until it ends"
          : `No other instance of ${device} starts until it ends`;
      this.#log(
        "error",
        `${message}. ${blocks}; ending the process by its id, or a restart of the rack, ends it.`,
        stuck.pid === undefined ? undefined : { pid: stuck.pid },
      );
    } else {
      message = `${what}: the thread of firmware ${stuck.firmware} did not stop within ${this.#hookTimeout} ms of its termination; it is stuck in native code`;
      const blocks =
        device === undefined
          ? "The rack doesn't load this firmware again until the thread stops"
          : `No other instance of ${device} starts until the thread stops`;
      this.#log(
        "error",
        `${message}. ${blocks}; only a restart of the rack reclaims a thread that never stops.`,
      );
    }
    if (device !== undefined) {
      const error = reportedOf(new RackError("RACK_DEVICE_FAULT", message));
      this.#emit({ type: "fault", device, firmware: stuck.firmware, error, reset: false });
    }
    void instance.closed.then(() => {
      if (!this.#stuck.delete(instance)) return;
      void this.#serialize(async () => this.#freePorts());
      if (stuck.form === "chassis") {
        this.#log("info", `${what}: the stuck process of firmware ${stuck.firmware} ended`, {
          ...(stuck.pid === undefined ? {} : { pid: stuck.pid }),
          stuckMs: Date.now() - stuck.since,
        });
        return;
      }
      this.#log("info", `${what}: the stuck thread of firmware ${stuck.firmware} stopped`, {
        stuckMs: Date.now() - stuck.since,
      });
    });
  }

  /** A stuck thread of the device. */
  #stuckDevice(name: string): Stuck | undefined {
    for (const stuck of this.#stuck.values()) if (stuck.device === name) return stuck;
    return undefined;
  }

  /** A stuck thread of a Worker that loaded the firmware without a name. */
  #stuckFirmware(hash: string): Stuck | undefined {
    for (const stuck of this.#stuck.values()) {
      if (stuck.device === undefined && stuck.firmware === hash) return stuck;
    }
    return undefined;
  }

  /** Why nothing of `what` starts while `stuck` runs. */
  #stuckMessage(what: string, stuck: Stuck): string {
    const since = new Date(stuck.since).toISOString();
    if (stuck.form === "chassis") {
      // @decision .agents/decisions/261211_025602-chassis-details.md#stuck-instances
      return `${what}: ${processOf(stuck)} of firmware ${stuck.firmware} has been stuck since ${since}; nothing of it starts until that process and its group end, or the rack restarts`;
    }
    return `${what}: a thread of firmware ${stuck.firmware} has been stuck in native code since ${since}; nothing of it starts until that thread stops, or the rack restarts`;
  }

  /** Announces that an instance has powered off. */
  #poweredOff(instance: Instance): void {
    this.#emit({
      type: "power",
      device: instance.slot,
      firmware: instance.firmware.hash,
      state: "off",
    });
    this.#log("info", `${instance.slot} powered off`, { firmware: instance.firmware.hash });
  }

  /**
   * Runs a hook whose failure doesn't stop what the rack is doing, and logs the failure.
   *
   * @returns `false` when the instance didn't answer within `hookTimeout`.
   */
  async #bestEffort(instance: Instance, hook: "deactivate" | "powerOff"): Promise<boolean> {
    try {
      await instance.hook(hook, this.#hookTimeout);
      return true;
    } catch (error) {
      this.#log("warn", `${instance.slot}: ${hook} failed`, { error: reportedError(error) });
      return !timedOut(error);
    }
  }

  #powered(instance: Instance): void {
    this.#emit({
      type: "power",
      device: instance.slot,
      firmware: instance.firmware.hash,
      state: "on",
    });
    this.#log("info", `${instance.slot} powered on`, { firmware: instance.firmware.hash });
  }

  // ---- Faults ----

  /**
   * Records a crash; returns whether the slot may reset. While an operation replaces the instance,
   * the crash limit waits: a new instance that serves clears the count, and {@link Rack.#recover}
   * applies the limit when the operation fails.
   *
   * @param instance The instance that crashed or failed to start, if there was one.
   * @param error The crash, as the JSON text of its reported form.
   * @param counts Whether it counts towards the crash limit; see {@link Rack.#lacked}.
   * @decision .agents/decisions/261227_210334-hot-swaps-of-hung-devices.md#what-an-operator-sees
   */
  #countCrash(slot: Slot, instance: Instance | undefined, error: string, counts: boolean): boolean {
    const now = Date.now();
    const window = crashWindow(slot.longestWatchdog);
    slot.crashes = slot.crashes.filter((time) => now - time < window);
    if (counts) slot.crashes.push(now);
    slot.crash = error;
    slot.error = error;
    slot.failed = performance.now();
    slot.tried = instance?.began ?? Number.POSITIVE_INFINITY;
    // A failure for want of a provider has nothing to do with the old instance that still retires, so
    // the device starts beside that one again, once the provider runs.
    // @decision .agents/decisions/261227_041229-crash-after-hot-swap.md#starting-again-beside-the-old-instance
    if (slot.retiring !== undefined && this.#lacked(slot, slot.tried)) slot.retiring.beside = false;
    const { hash: firmware } = instance?.firmware ?? slot.firmware;
    if (slot.crashes.length > CRASH_LIMIT && slot.state !== "swapping") {
      this.#faultAtLimit(slot, firmware);
      return false;
    }
    this.#emit({ type: "fault", device: slot.name, firmware, error, reset: true });
    return true;
  }

  /** Leaves a slot faulted whose last crash has taken it over the crash limit. */
  #faultAtLimit(slot: Slot, firmware: string): void {
    slot.state = "faulted";
    const error = slot.crash as string;
    this.#emit({ type: "fault", device: slot.name, firmware, error, reset: false });
    const window = crashWindow(slot.longestWatchdog);
    this.#log(
      "error",
      `${slot.name} faulted after ${slot.crashes.length} crashes within ${window / 1000} s`,
    );
  }

  /**
   * Brings back a device that is down after a crash, or after a start of its old firmware that
   * failed, unless it has reached the crash limit. On probation it falls back to its known-good
   * firmware, together with the devices on the same probation; otherwise, or when that start failed
   * for want of a provider, it resets from the firmware that it ran.
   *
   * @param fallback For a device that went back without an instance, as {@link Rack.#reset} has it.
   * @decision .agents/decisions/261117_005743-fallback-rollback-and-history.md#passive-fallback
   */
  #recover(slot: Slot, fallback?: string): void {
    const now = Date.now();
    const window = crashWindow(slot.longestWatchdog);
    slot.crashes = slot.crashes.filter((time) => now - time < window);
    if (slot.crashes.length > CRASH_LIMIT) {
      // A crash that came while an operation replaced the instance has said that the device starts
      // again.
      if (slot.state !== "faulted") this.#faultAtLimit(slot, slot.firmware.hash);
      return;
    }
    const probation = this.#probationOf(slot);
    const { crash } = slot;
    if (probation === undefined || crash === undefined || slot.fellBack) {
      // Meanwhile, a need of its own can have lost its provider, and another's can have waited for
      // it, which turns to a third device when it ends faulted.
      void this.#reset(slot, fallback).then(() => this.#serialize(() => this.#settle()));
      return;
    }
    if (probation.group.length > 1) {
      const { hash } = slot.firmware;
      slot.state = "resetting";
      if (slot.retiring !== undefined) this.#waitsForOld(slot);
      void this.#operate("fallback", () => this.#fallBackGroup(slot, hash, crash));
      return;
    }
    this.#endProbation(probation);
    const context = { cause: "fallback" as const, started: Date.now(), crash };
    void updates.run(context, () => this.#fallBack(slot, crash));
  }

  /**
   * Says that a device stays down until the instance that a hot swap has replaced has ended, which
   * then waits no longer for connections that have sent no request.
   *
   * @decision .agents/decisions/261227_041229-crash-after-hot-swap.md#starting-again-beside-the-old-instance
   * @decision .agents/decisions/261227_041229-crash-after-hot-swap.md#what-an-operator-sees
   */
  #waitsForOld({ name, retiring }: Slot): void {
    this.#log("warn", `${name} waits for its old instance to end before it starts again`);
    retiring?.old.hurry(this.#hookTimeout);
  }

  /**
   * Resets a slot from the same firmware: a new instance runs `powerOn`, `selfTest`, and
   * `activate`. A failed attempt counts as another crash, unless it can have come for want of a
   * device that this one uses. While a thread of the device is stuck, the slot is faulted instead.
   *
   * @param fallback For a fallback, the crash on probation that caused it, as the JSON text of its
   *   reported form: the slot reports `degraded`, with this error, from the moment the new instance
   *   is installed.
   * @returns Whether it installed an instance; the slot's error then says why not, unless the rack
   *   stopped or the device left meanwhile.
   */
  #reset(slot: Slot, fallback?: string): Promise<boolean> {
    slot.reset = this.#runReset(slot, fallback);
    return slot.reset;
  }

  async #runReset(slot: Slot, fallback: string | undefined): Promise<boolean> {
    const over = () => this.#phase !== "running" || gone(slot);
    let recovers = false;
    slot.busy = true;
    slot.state = "resetting";
    try {
      while (!over()) {
        if (slot.startsServed && !(await this.#untilServed(slot, over))) return false;
        // Beside the instance that a hot swap has replaced, which still answers what came to it, the
        // device starts once. That one can hold something that no two instances have at a time, so
        // when the start fails, or its instance crashes, the next one waits.
        // @decision .agents/decisions/261227_041229-crash-after-hot-swap.md#starting-again-beside-the-old-instance
        const { retiring } = slot;
        if (retiring !== undefined) {
          if (retiring.beside || slot.fru.swap === "cold") {
            this.#waitsForOld(slot);
            await retiring.ended;
          } else retiring.beside = true;
        }
        // @decision .agents/decisions/261117_185131-ending-instances.md#stuck-threads
        await this.#stopping(slot.name);
        if (over()) return false;
        const stuck = this.#stuckDevice(slot.name);
        if (stuck !== undefined) {
          const failure = new RackError("RACK_DEVICE_FAULT", this.#stuckMessage(slot.name, stuck));
          slot.state = "faulted";
          slot.error = reportedOf(failure);
          this.#log("error", `${slot.name} faulted instead of resetting: ${failure.message}`);
          return false;
        }
        this.#log("warn", `${slot.name} resetting`, { crashes: slot.crashes.length });
        let instance: Instance | undefined;
        try {
          instance = await this.#boot(
            slot.firmware,
            slot.name,
            slot.u,
            slot.config,
            "RACK_MANIFEST",
            slot.form,
          );
          if (!over()) {
            slot.wiring = this.#nextWires(slot);
            instance.wiring = slot.wiring;
            await this.#backplane.connect(instance);
            await this.#powerOn(instance);
          }
          if (over()) {
            await this.#end(instance, slot.name);
            return false;
          }
          fill(slot, instance);
          slot.form = instance.form;
          slot.fru = instance.fru as Fru;
          slot.model = slot.fru.model;
          slot.height = slot.fru.height;
          // The state is final before the install awaits, so status() never shows a fallback
          // online in between.
          slot.state = fallback === undefined ? "online" : "degraded";
          if (fallback !== undefined) slot.error = fallback;
          // After a fallback that failed, new firmware resets too. It becomes known-good once an
          // instance of it has got through a whole probation.
          // @decision .agents/decisions/261117_005743-fallback-rollback-and-history.md#known-good-firmware-and-probation
          if (this.#probationOf(slot) !== undefined) this.#startProbation([slot.name]);
          await this.#backplane.install(slot, instance, null);
          // The devices that its every needs reach can have changed since it linked to them.
          // @decision .agents/decisions/261121_065823-hot-plug-directories.md#every-needs
          await this.#backplane.syncEvery(instance);
          if (instance.dead) {
            // It exited while it was being installed. onExit counted the crash and left the
            // reset to this loop, which was still running; at the crash limit it set the slot
            // faulted during the await, which narrowing on the assignment above cannot see.
            if ((slot.state as SlotState) === "faulted") return false;
            // On probation, such a crash takes the device back, as any other does.
            // @decision .agents/decisions/261117_005743-fallback-rollback-and-history.md#passive-fallback
            recovers = this.#probationOf(slot) !== undefined;
            if (recovers) return false;
            slot.state = "resetting";
            continue;
          }
          this.#powered(instance);
          return true;
        } catch (error) {
          const counts = !this.#lacked(slot, slot.failed);
          const lacked = this.#lacked(slot, instance?.began ?? Number.POSITIVE_INFINITY);
          const { crash } = slot;
          if (instance !== undefined) await this.#end(instance, slot.name);
          if (over()) return false;
          if (!this.#countCrash(slot, instance, reportedOf(error), counts)) return false;
          slot.startsServed = true;
          // A probation takes the device back, as after a crash, but not for want of a provider.
          // @decision .agents/decisions/261224_055131-starting-once-providers-run.md#when-the-old-firmware-doesnt-start-either
          if (lacked) slot.crash = crash;
          recovers = this.#probationOf(slot) !== undefined;
          if (recovers) return false;
        }
      }
      return false;
    } finally {
      slot.busy = false;
      if (recovers) this.#recover(slot);
      this.#changed();
    }
  }

  /**
   * Waits, at most `hookTimeout`, until each device that one uses at its next start, and that is
   * down until a reset, a fallback, or an operation brings it back, runs again, is faulted, or has
   * left, or until it is its turn; see {@link Rack.#hasTurn}.
   *
   * @returns `false` when the rack stopped, the device left, or {@link Rack.#endWaits} came first.
   * @decision .agents/decisions/261224_055131-starting-once-providers-run.md#after-a-crash
   */
  async #untilServed(slot: Slot, over: () => boolean): Promise<boolean> {
    const limit = this.#limit();
    try {
      for (;;) {
        const { name } = slot;
        const awaited = this.#comingBack(slot, this.#nextWires(slot));
        let down: readonly string[] = awaited.map((other) => other.name);
        const held = slot.waits.length > 0 && this.#reloadHolds(slot);
        if (held && down.length === 0) down = slot.waits;
        const { length } = slot.waits;
        const grew = down.some((other) => !slot.waits.includes(other));
        slot.waits = down;
        if (limit.late || (!held && this.#hasTurn(slot))) {
          slot.waits = [];
          return true;
        }
        if (grew) {
          this.#log("warn", `${name} waits for ${down.join(", ")} before it starts again`);
        }
        // Now that it waits for others, it can be the turn of another one of its circle.
        if ((grew || down.length < length) && this.#awaits(name).has(name)) this.#changed();
        await this.#change.promise;
        if (over() || slot.waits !== down) return false;
      }
    } finally {
      limit.clear();
    }
  }

  /**
   * Whether the reload that runs is still to replace a device that waits, or to turn a need of its,
   * either of which it refuses to while that one starts.
   */
  #reloadHolds(slot: Slot): boolean {
    if (this.#coming === undefined) return false;
    if (this.#coming.has(slot.name)) return true;
    if (slot.next === undefined) {
      // Without a layout to reach, a reload turns only the needs whose port a replacement takes away,
      // and, as it ends, those without a provider, whose port a replacement can be still to bring.
      if (this.#lacking(slot).length > 0) return true;
      return this.#used(slot).some(({ info, provider, port }) => {
        const coming = this.#comingFru(provider);
        return coming !== undefined && !fits(coming.provides[port], info);
      });
    }
    try {
      return this.#checkTurn(slot, this.#wire(slot)).length > 0;
    } catch {
      // A port that one of them is to get isn't there yet.
      return true;
    }
  }

  /**
   * Ends the resets of the devices among `slots` that wait for a provider, so that an operation or
   * a fallback can replace them. When that fails, they are to reset again.
   *
   * @returns Those that waited.
   * @decision .agents/decisions/261224_055131-starting-once-providers-run.md#operations
   */
  async #endWaits(slots: readonly Slot[]): Promise<ReadonlySet<Slot>> {
    const waiting = slots.filter((slot) => slot.waits.length > 0);
    for (const slot of waiting) slot.waits = [];
    if (waiting.length > 0) this.#changed();
    await Promise.all(waiting.map((slot) => slot.reset));
    return new Set(waiting);
  }

  /**
   * Waits, at most `hookTimeout`, until none of `devices` is {@link engaged}.
   *
   * @returns Whether none is.
   */
  async #untilQuiet(devices: readonly Slot[]): Promise<boolean> {
    const limit = this.#limit();
    // All of them at the same moment, since one can start as its wait ends.
    const engages = () => devices.some((slot) => !gone(slot) && engaged(slot));
    while (!limit.late && engages()) await this.#change.promise;
    limit.clear();
    return !engages();
  }

  /** The end of a wait for {@link Rack.#change}, `hookTimeout` from now, which wakes it. */
  #limit(): { late: boolean; clear: () => void } {
    const timer = armTimer(this.#hookTimeout, () => {
      limit.late = true;
      this.#changed();
    });
    const limit = { late: false, clear: () => timer?.clear() };
    return limit;
  }

  /** The wires with which a device starts again. */
  #nextWires(slot: Slot): Map<string, Wire> {
    // Its provider can be down, such as one that crashed with it. Beside a reload, which turns it
    // like any other device, it keeps that one.
    const orDown = this.#coming === undefined;
    return new Map([...slot.wiring, ...this.#unserved(slot, orDown)]);
  }

  /**
   * Whether a crash or a failed start of a device can have come for want of one that it uses: that
   * one is down, or was since a moment, such as the last failure of the device, or a reload can be
   * still to bring its port. One that is down and uses the device in turn is no reason, since it can
   * be down for want of this one, and the two would excuse each other for ever.
   *
   * @param since That moment, by `performance.now()`.
   * @decision .agents/decisions/261224_055131-starting-once-providers-run.md#after-a-crash
   */
  #lacked(device: Wired, since: number): boolean {
    const { ported } = this.#slots.get(device.name) ?? { ported: 0 };
    if (ported > since || this.#portless(device).length > 0) return true;
    const used = this.#uses(device, true);
    // The device, and those that use it, directly or through others.
    const users = new Set([device.name]);
    for (const user of users) {
      for (const [{ name }, providers] of used) if (providers.has(user)) users.add(name);
    }
    return [...used.keys()].some(
      ({ name, installed, turned }) => (installed === null || turned > since) && !users.has(name),
    );
  }

  /**
   * The devices that one uses and that are down until a reset, a fallback, or an operation brings
   * them back, or a reload their ports.
   *
   * @param wiring The wires with which it is to start.
   */
  #comingBack(slot: Slot, wiring: ReadonlyMap<string, Wire> = slot.wiring): Slot[] {
    const used = [...this.#uses({ ...slot, wiring }).keys()];
    const down = used.filter(({ installed }) => installed === null);
    return [...new Set([...down, ...this.#portless(slot)])];
  }

  /**
   * While a reload runs, which can be still to bring them, the providers of a device that lack the
   * ports to which its needs are wired.
   */
  #portless(device: Wired): Slot[] {
    if (this.#coming === undefined) return [];
    return usesOf(device).flatMap(({ info, provider, port }) => {
      const slot = this.#slots.get(provider);
      return slot === undefined || fits(slot.fru.provides[port], info) ? [] : [slot];
    });
  }

  /**
   * Whether a device that waits is to start: it waits for none any more, or each one that it waits
   * for, directly or through others, waits for it in turn, and comes after it. First come those of
   * which a provider has come back since their last start began, as they can fare better now, the one
   * that lacks the fewest others before the rest, and then the one that failed first. So one of a
   * circle starts at a time, and when it fails, it goes behind the others.
   *
   * @decision .agents/decisions/261224_055131-starting-once-providers-run.md#after-a-crash
   */
  #hasTurn(slot: Slot): boolean {
    const lacks = (one: Slot) => {
      const providers = [...this.#providers(one)].flatMap((name) => this.#slots.get(name) ?? []);
      const up = providers.filter(({ installed }) => installed !== null);
      const back = one.ported > one.tried || up.some(({ turned }) => turned > one.tried);
      return back ? providers.length - up.length : Number.POSITIVE_INFINITY;
    };
    const mine = lacks(slot);
    return [...this.#awaits(slot.name)].every((name) => {
      const other = this.#slots.get(name);
      if (other === undefined || !this.#awaits(name).has(slot.name)) return false;
      const theirs = lacks(other);
      return mine === theirs ? slot.failed <= other.failed : mine < theirs;
    });
  }

  /**
   * The devices that one uses, but for those that are faulted: its providers, and what each of
   * these that runs uses in turn, since a call to that one can fail for want of it.
   *
   * @param pastDown Whether also what those use that are down.
   * @returns Each of them with the names of what it uses itself, or with none where that wasn't
   *   followed.
   */
  #uses(device: Wired, pastDown = false): ReadonlyMap<Slot, ReadonlySet<string>> {
    const used = new Map<Slot, ReadonlySet<string>>();
    const names = new Set(this.#providers(device));
    for (const name of names) {
      const slot = this.#slots.get(name);
      if (slot === undefined || slot.state === "faulted" || name === device.name) continue;
      const providers =
        pastDown || slot.installed !== null ? this.#providers(slot) : new Set<string>();
      used.set(slot, providers);
      for (const next of providers) names.add(next);
    }
    return used;
  }

  /** The providers of a device's needs, and the devices that its every needs reach. */
  #providers(device: Wired): ReadonlySet<string> {
    const { wires } = this.#everyOf({ slot: device.name, fru: device.fru });
    return new Set([...this.#used(device), ...wires.values()].map(({ provider }) => provider));
  }

  /** The devices for which the reset of one waits, directly or through others. */
  #awaits(name: string): ReadonlySet<string> {
    const awaited = new Set(this.#slots.get(name)?.waits);
    for (const next of awaited) {
      for (const further of this.#slots.get(next)?.waits ?? []) awaited.add(further);
    }
    return awaited;
  }

  // ---- Reporting ----

  #status(): SlotStatus[] {
    if (this.#phase === "stopped") return [];
    const now = Date.now();
    const owners = this.#owners();
    return this.#ordered().map((slot) => {
      const status: SlotStatus = {
        name: slot.name,
        model: slot.model,
        u: slot.u,
        height: slot.height,
        state: slot.state,
        firmware: slot.installed?.firmware.hash ?? null,
        source: slot.source,
        inFlight: slot.installed?.serving ?? 0,
        crashes: slot.crashes.filter((time) => now - time < crashWindow(slot.longestWatchdog))
          .length,
        knownGood: this.#knownGood.get(slot.name)?.firmware.hash ?? null,
        watchdogs: slot.installed?.watchdogs ?? [],
        stuck: [...this.#stuck]
          .filter(([, stuck]) => stuck.device === slot.name)
          .map(([instance, { firmware, since, pid }]) => ({
            firmware,
            since,
            ...(pid === undefined ? {} : { pid }),
            listeners: this.#listenerStatus(instance, true),
          })),
        listeners: this.#listenerStatus(slot.installed),
      };
      // The form of a chassis device, and its installed instance's process id; neither for sled.
      // @decision .agents/decisions/261210_082430-chassis-form.md#observation
      // @decision .agents/decisions/261211_025602-chassis-details.md#a-change-of-form
      if (slot.form === "chassis") {
        status.form = "chassis";
        const pid = slot.installed?.pid;
        if (pid !== undefined) status.pid = pid;
      }
      const owner = owners.get(slot.name);
      if (owner !== undefined) status.owner = owner;
      if (slot.hotplug) status.hotplug = true;
      if (slot.firmware.packaged === true) status.packaged = true;
      // A device that is down, as until its fallback, has no instance on probation.
      const probation = slot.installed === null ? undefined : this.#probationOf(slot);
      if (probation !== undefined) status.probationUntil = probation.until;
      // Each read gets an error of its own, parsed from the text that the slot keeps.
      // @decision .agents/decisions/261210_222701-error-data-in-reports.md#fresh-objects
      if (slot.error !== undefined) status.error = readError(slot.error);
      return status;
    });
  }

  async #metrics(): Promise<RackMetrics> {
    if (this.#phase !== "running") return { devices: [], outside: { ports: {}, unrouted: 0 } };
    const instances: Instance[] = [];
    for (const slot of this.#ordered()) {
      if (slot.installed !== null && !slot.removed) instances.push(slot.installed);
    }
    const answers = await Promise.allSettled(
      instances.map((instance) => instance.metrics(this.#hookTimeout)),
    );
    const devices: DeviceMetrics[] = [];
    for (const [index, answer] of answers.entries()) {
      const instance = instances[index] as Instance;
      // An instance that died or did not answer in time is left out.
      if (answer.status === "fulfilled") {
        devices.push({ device: instance.slot, firmware: instance.firmware.hash, ...answer.value });
      }
    }
    return { devices, outside: this.#backplane.outside() };
  }

  /**
   * Reports a failed operation on a device: the slot, the history, and the feed keep the reported
   * form of its error, and the log line holds up to 16,384 characters of its message, cut before
   * it is joined, so that a long message isn't copied whole into the line's.
   *
   * @returns The error, which the operation throws as it came.
   * @decision .agents/decisions/261210_222701-error-data-in-reports.md#where-the-reported-form-applies
   * @decision .agents/decisions/261212_044259-log-entry-bounds.md#where-messages-are-cut
   */
  #swapFailed(
    device: string,
    action: SwapAction,
    from: string | null,
    to: string | null,
    error: RackError,
    slot?: Slot,
    mode: ReloadMode = action === "swap" ? "hot" : action,
    group?: GroupKey,
  ): RackError {
    const reported = reportedOf(error);
    if (slot !== undefined) slot.error = reported;
    this.#emit({ type: "swap", device, action, mode, from, to, error: reported }, group);
    this.#log("error", `${action} of ${device} failed: ${cutMessage(error.message)}`, {
      code: error.code,
    });
    return error;
  }

  /**
   * Emits an event: a swap goes into the history, the feed keeps its record, and each listener
   * gets an object of its own, its error parsed from the text that the rack keeps.
   *
   * @decision .agents/decisions/261210_222701-error-data-in-reports.md#fresh-objects
   */
  #emit(event: Emitted, group?: GroupKey): void {
    this.#changed();
    if (event.type === "swap") this.#record(event, group);
    // Kept before the listeners run, so that one that reads the feed finds the event there.
    this.#keep(readEvent(event));
    this.#deliver(() => readEvent(event));
  }

  /** Wakes what waits for a change of a device's state, once the present code has made it. */
  #changed(): void {
    this.#change.resolve();
    this.#change = Promise.withResolvers();
  }

  /** Hands each listener the event that `make` makes for it, an object of its own. */
  #deliver(make: () => RackEvent): void {
    for (const listener of [...this.#listeners]) {
      try {
        listener(make());
      } catch {
        // A failing listener must not break the rack or the other listeners.
      }
    }
  }

  /**
   * Keeps an event in the feed as the JSON text of its record, unless it is a log entry of level
   * `debug`, which costs nothing: a device's debugging can't push the other records out. A
   * record beyond {@link FEED_LIMIT} drops the oldest. It never throws, so that the listeners
   * that `#emit` calls next still get the event.
   *
   * @decision .agents/decisions/261124_055114-rack-dashboard.md#the-rack-keeps-its-recent-events
   */
  #keep(event: RackEvent): void {
    if (event.type === "log" && event.level === "debug") return;
    // A log entry keeps its own time, which the spread puts in place of the rack's.
    const record: EventRecord = { seq: this.#feedSeq + 1, time: Date.now(), ...event };
    this.#feed.push(recordText(record));
    // The number is spent only on a record that the feed holds, so that #events finds no gaps.
    this.#feedSeq = record.seq;
    if (this.#feed.length > FEED_LIMIT) this.#feed.shift();
  }

  /**
   * The records of the feed whose `seq` is greater than `after`, oldest first; all of them for 0.
   *
   * @throws RackError `RACK_INVALID_INPUT` for an `after` that isn't a whole number of 0 or more.
   * @decision .agents/decisions/261124_055114-rack-dashboard.md#the-rack-keeps-its-recent-events
   */
  #events(after = 0): EventRecord[] {
    if (!(Number.isInteger(after) && after >= 0)) {
      throw new RackError("RACK_INVALID_INPUT", "events: after must be a whole number, 0 or more");
    }
    // #keep numbers the records it holds without gaps, so the newest one's number places the first
    // to read.
    const first = Math.max(0, this.#feed.length - (this.#feedSeq - after));
    return this.#feed.slice(first).map((text) => JSON.parse(text) as EventRecord);
  }

  /**
   * Logs an entry of the rack's own, whose data the rack makes, and writes once as JSON.
   *
   * @decision .agents/decisions/261210_222701-error-data-in-reports.md#fresh-objects
   */
  #log(level: LogEntry["level"], message: string, data?: unknown, device?: string): void {
    this.#entry(level, message, device, data === undefined ? undefined : plainText(data), false);
  }

  /**
   * Logs an entry whose data is the JSON text `text`: the feed keeps its record first, then the
   * logger and each listener get an entry of their own, its data parsed from that text for each of
   * them, so that none of them changes what another gets or what the rack keeps. `cut` marks a
   * device's entry whose data its Worker host cut. The message is cut to 16,384 characters first,
   * for every entry: the rack's own, the instance's warnings, and the management endpoint's. A
   * device's comes within the bound, as its Worker host cuts it.
   *
   * @decision .agents/decisions/261210_222701-error-data-in-reports.md#fresh-objects
   * @decision .agents/decisions/261211_073412-device-log-data.md#what-each-receiver-gets
   * @decision .agents/decisions/261212_044259-log-entry-bounds.md#where-messages-are-cut
   */
  #entry(
    level: LogEntry["level"],
    message: string,
    device: string | undefined,
    text: string | undefined,
    cut: boolean,
  ): void {
    const entry: LogEntry = { time: Date.now(), level, message: cutMessage(message) };
    if (device !== undefined) entry.device = device;
    const own = (): LogEntry => {
      const fresh: LogEntry =
        text === undefined ? { ...entry } : { ...entry, data: JSON.parse(text) };
      if (cut) fresh.cut = true;
      return fresh;
    };
    // Kept before the logger runs, so that neither it nor a listener changes the record. The feed
    // leaves out entries of level debug, whose data isn't parsed for it then.
    if (level !== "debug") this.#keep({ type: "log", ...own() });
    try {
      this.#logger(own());
    } catch {
      // A failing logger must not break the rack; listeners still receive the entry.
    }
    this.#deliver(() => ({ type: "log", ...own() }));
  }

  #ordered(): Slot[] {
    return [...this.#slots.values()].sort((a, b) => a.u - b.u);
  }

  #layout(): Layout[] {
    return this.#ordered()
      .filter((slot) => !slot.removed)
      .map(({ name, u, height, next }) => ({ name, u, height: next ?? height }));
  }
}

/**
 * The most characters of the firmware hash that `rollback()` takes as `to`: far more than a hash
 * has, and few enough that a wrong one can't swell what the rack records of the rollback.
 *
 * @decision .agents/decisions/261124_100151-after-the-dashboard-review.md#rollback-and-restart-check-their-options
 */
const TO_MAX = 128;

/**
 * Why the options of `restart()` or `rollback()` are of the wrong kind, as an error to fail with
 * before the rack does anything; `undefined` for options it takes. Code that breaks the types,
 * and the management endpoint, which passes on what a client sent, can give such options.
 *
 * @decision .agents/decisions/261124_100151-after-the-dashboard-review.md#rollback-and-restart-check-their-options
 */
function wrongOptions(op: "restart" | "rollback", options: unknown): RackError | undefined {
  if (typeof options !== "object" || options === null || Array.isArray(options)) {
    return new RackError("RACK_INVALID_INPUT", `${op}: its options must be an object`);
  }
  if (op === "restart") {
    const { cascade } = options as { cascade?: unknown };
    return cascade === undefined || typeof cascade === "boolean"
      ? undefined
      : new RackError("RACK_INVALID_INPUT", "restart: cascade must be true or false");
  }
  const { to } = options as { to?: unknown };
  return to === undefined || (typeof to === "string" && to.length <= TO_MAX)
    ? undefined
    : new RackError(
        "RACK_INVALID_INPUT",
        `rollback: to must be a firmware hash, a string of at most ${TO_MAX} characters`,
      );
}

/**
 * The most records the feed of recent events keeps: a new one beyond them drops the oldest.
 *
 * @decision .agents/decisions/261124_055114-rack-dashboard.md#bounds
 */
const FEED_LIMIT = 1_000;

/**
 * The most characters of one record of the feed, as JSON; a longer record is cut.
 *
 * @decision .agents/decisions/261124_055114-rack-dashboard.md#bounds
 */
const RECORD_MAX = 4_096;

/**
 * The most characters of each message of a record that is cut, the last of them `…`.
 *
 * @decision .agents/decisions/261124_055114-rack-dashboard.md#the-rack-keeps-its-recent-events
 */
const CUT_MESSAGE = 1_024;

/**
 * The most characters of the device's name in a record kept at its minimum, the last of them `…`.
 * JSON writes a character as six at most, so that record stays well within {@link RECORD_MAX}.
 *
 * @decision .agents/decisions/261124_055114-rack-dashboard.md#bounds
 */
const MINIMAL_NAME = 256;

/**
 * A record of the feed as the JSON text that the feed keeps, of at most {@link RECORD_MAX}
 * characters. A longer one loses its `data` and its error's `data`, has its message and its
 * error's message cut to {@link CUT_MESSAGE} characters, and gets `cut: true`.
 *
 * Messages full of characters that JSON escapes, which take up to six characters each, can leave
 * the record too long still, and so can a device's name, an error's code, or a swap's `from` or
 * `to` thousands of characters long: those texts are then cut shorter, by half each time, until
 * the record fits, and a `from` or `to` that isn't a string is cut as its `String()`.
 *
 * It never throws, and its text never exceeds the bound: a record that JSON can't write, or that
 * the cuts leave too long, is kept at its minimum, as {@link minimalText} writes it.
 *
 * Exported for the tests of the feed, since `rollback()` refuses a `to` that would need these
 * cuts; racku's entry points don't export it.
 *
 * @decision .agents/decisions/261124_055114-rack-dashboard.md#the-rack-keeps-its-recent-events
 * @decision .agents/decisions/261124_100151-after-the-dashboard-review.md#rollback-and-restart-check-their-options
 */
export function recordText(record: EventRecord): string {
  // A record carries `cut: true` whenever its error does.
  // @decision .agents/decisions/261210_222701-error-data-in-reports.md#where-the-reported-form-applies
  const marked =
    errorCut(record) && record.cut !== true ? { ...record, cut: true as const } : record;
  try {
    let text = recordJson(marked);
    for (let limit = CUT_MESSAGE; text.length > RECORD_MAX && limit >= 1; limit >>= 1) {
      text = recordJson(cutRecord(marked, limit, limit < CUT_MESSAGE));
    }
    if (text.length <= RECORD_MAX) return text;
  } catch {
    // A field other than the details holds what JSON can't write, such as a circular `to` that
    // code gave rollback() against its type; the minimum below holds none of those fields.
  }
  return minimalText(marked);
}

/** Whether a record's error carries `cut: true`. */
function errorCut(record: EventRecord): boolean {
  if (record.type === "power" || record.type === "log") return false;
  return (record.error as { cut?: unknown } | undefined)?.cut === true;
}

/**
 * A record as JSON, with its details as `--log json` writes them: a `bigint` as a string ending in
 * `n`, and details that JSON can't hold otherwise, such as circular ones, as their `String()`.
 * A log record's details are its `data`, and a swap's or a fault's, its error's `data`.
 *
 * @throws TypeError when a field other than the details holds what JSON can't write, which only
 *   code that breaks the types gives, such as a circular `to` of rollback().
 */
function recordJson(record: EventRecord): string {
  try {
    return JSON.stringify(record, bigints);
  } catch {
    // The rack's own fields are strings, numbers, booleans, or null, so the details failed,
    // unless code gave a value against its type, which this throws for again.
    return JSON.stringify(detailsAsText(record));
  }
}

/**
 * A record at its minimum, as JSON: its `seq`, `time`, and `type`, its device's name cut to
 * {@link MINIMAL_NAME} characters, and `cut: true`. Every field is one the rack sets, so JSON
 * writes it, and its text stays within {@link RECORD_MAX}.
 */
function minimalText(record: EventRecord): string {
  const minimal: Record<string, unknown> = {
    seq: record.seq,
    time: record.time,
    type: record.type,
  };
  // Every record but a log entry of the rack's own names a device.
  if (typeof record.device === "string") minimal.device = cutText(record.device, MINIMAL_NAME);
  minimal.cut = true;
  return JSON.stringify(minimal);
}

/** A record whose details are their text, as {@link detailText} gives it. */
function detailsAsText(record: EventRecord): EventRecord {
  if (record.type === "log") return { ...record, data: detailText(record.data) };
  if (record.type === "power" || record.error === undefined) return record;
  return { ...record, error: { ...record.error, data: detailText(record.error.data) } };
}

/**
 * A record without its details, and with its messages cut to `limit` characters; with `names`,
 * also its device's name, its error's code, and a swap's `from` and `to`. A value that isn't a
 * string, such as a `to` that code gave rollback() against its type, is cut as its `String()`,
 * so that it can't keep the record long; `null` stays.
 */
function cutRecord(record: EventRecord, limit: number, names: boolean): EventRecord {
  const shorten = (value: unknown) =>
    value === null || value === undefined
      ? value
      : cutText(typeof value === "string" ? value : (detailText(value) ?? ""), limit);
  const fields: Record<string, unknown> = { ...record, cut: true };
  // JSON leaves out a field that is undefined.
  fields.data = undefined;
  fields.message = shorten(fields.message);
  if (names) {
    fields.device = shorten(fields.device);
    if (record.type === "swap") {
      fields.from = shorten(record.from);
      fields.to = shorten(record.to);
    }
  }
  if (record.type !== "power" && record.type !== "log" && record.error !== undefined) {
    const { code, message, data, cut } = record.error;
    const error: Record<string, unknown> = {
      code: names ? shorten(code) : code,
      message: shorten(message),
    };
    // An error that the feed cuts carries `cut: true` too, as one that the rack cut already does.
    // @decision .agents/decisions/261210_222701-error-data-in-reports.md#where-the-reported-form-applies
    if (cut === true || data !== undefined || error.code !== code || error.message !== message) {
      error.cut = true;
    }
    fields.error = error;
  }
  return fields as EventRecord;
}

/**
 * An error as a reader gets it, in its reported form: an object of its own, parsed from the text
 * that the rack keeps.
 *
 * @decision .agents/decisions/261210_222701-error-data-in-reports.md#fresh-objects
 */
function readError(text: string): ReportedError {
  return JSON.parse(text) as ReportedError;
}

/**
 * The texts of the reported forms that the rack made, by the error they came from, so that the
 * records, the events, and the results of one failure share one making.
 */
const reportedTexts = new WeakMap<object, string>();

/**
 * The reported form of an error, as the JSON text that the rack keeps, made once for each error.
 *
 * @decision .agents/decisions/261210_222701-error-data-in-reports.md#where-the-reported-form-applies
 */
function reportedOf(error: unknown): string {
  if (typeof error !== "object" || error === null) return reportedText(error);
  let text = reportedTexts.get(error);
  if (text === undefined) {
    text = reportedText(error);
    reportedTexts.set(error, text);
  }
  return text;
}

/** The reported form of an error, as an object of the reader's own, for a result. */
function freshError(error: unknown): ReportedError {
  return readError(reportedOf(error));
}

/** An event as a listener or the feed gets it: an object of its own, its error parsed. */
function readEvent(event: Emitted): RackEvent {
  if (event.type === "power" || event.error === undefined) return { ...event } as RackEvent;
  return { ...event, error: readError(event.error) } as RackEvent;
}

/** A record of the history as a reader gets it: an object of its own, its error parsed. */
function readRecord(record: KeptRecord): UpdateRecord {
  const { error, ...fields } = record;
  return error === undefined ? fields : { ...record, error: readError(error) };
}

/**
 * The rack's own log data as JSON text, of which each receiver parses an object of its own:
 * written by the rule, so that data that JSON can't write, which the rack doesn't make, is its
 * text. `undefined` for data of which JSON writes nothing, or that has no text either.
 */
function plainText(data: unknown): string | undefined {
  try {
    return JSON.stringify(data, bigints);
  } catch {
    // Data that JSON can't write even so is written as its text, as a device's is.
    const text = detailText(data);
    return text === undefined ? undefined : JSON.stringify(text);
  }
}

/**
 * An event as the rack emits it, the error of a swap or a fault as the JSON text of its reported
 * form, which each reader parses into an object of its own.
 *
 * @decision .agents/decisions/261210_222701-error-data-in-reports.md#fresh-objects
 */
type Emitted =
  | Extract<RackEvent, { type: "power" }>
  | (Omit<Extract<RackEvent, { type: "swap" }>, "error"> & { error?: string })
  | (Omit<Extract<RackEvent, { type: "fault" }>, "error"> & { error: string });

/** A record of the history as the rack keeps it, its error as the text of its reported form. */
type KeptRecord = Omit<UpdateRecord, "error"> & { error?: string };

/** An instance being ended: the device it belongs to, and whether its thread stopped in time. */
interface Ending {
  /** The device's name; `undefined` for a Worker that loaded firmware without a name. */
  device: string | undefined;
  done: Promise<boolean>;
}

/** A listener's address in the rack's table, and the device whose instance reserved it. */
interface Address extends Omit<InheritedListener, "held"> {
  device: string;
  /** Whether its listener shares the port, as the rack last had it bind. */
  shared: boolean;
}

/**
 * A stuck thread: the instance's {@link StuckThread} status, and the device it belongs to. For a
 * `chassis` instance, its child or a process of its group, which `pid` names when the bridge
 * reported it.
 */
interface Stuck extends Omit<StuckThread, "listeners"> {
  /** As in {@link Ending}; a stuck thread without a device keeps its firmware from loading. */
  device: string | undefined;
  form: Form;
}

interface Booted {
  u: number;
  config: unknown;
  firmware: Firmware;
  instance: Instance;
  /** A hot-plug device, or a copy that one owns. */
  hotplug?: boolean;
  /** For a copy, the instance whose `own` need it serves. */
  owner?: string | undefined;
  /** As an executable starts with outside files: what {@link Rack.#readPackaged} gives for it. */
  packaged?: PackagedRun | undefined;
  /** What a plug gives the device; by default its instance's form, with the firmware's file. */
  declared?: Declared;
}

/** How a device of an executable would run without the outside files. */
interface PackagedRun {
  /** The packaged firmware of its file, or of the one that the plan would make it from. */
  firmware: Firmware;
  form: Form;
  config: unknown;
  /** What that firmware declares, or why it can't be read; `undefined` when the device runs it. */
  fru: Fru | RackError | undefined;
}

/**
 * A device's known-good firmware, with how the device ran it last, as which it falls back to it.
 * An executable's packaged firmware that never ran has how it would have run.
 *
 * @decision .agents/decisions/261222_235822-new-instances-in-the-declared-form.md#which-form-a-new-instance-starts-in
 * @decision .agents/decisions/261223_052414-configurations-that-ran.md#which-configuration-a-new-instance-gets
 */
interface KnownGood {
  readonly firmware: Firmware;
  ran: Pick<Slot, "form" | "config" | "fru" | "wiring">;
  /** The wires that it had last, which the update of a device that is still on trial can give it. */
  last?: Slot["wiring"];
}

/**
 * The configuration with which a reload, a swap, a restart, or a rollback starts a device from a
 * file: the manifest's for the manifest's file, and the one that the device runs for any other, to
 * which the manifest gave none, such as the one that a fallback brought back.
 *
 * @decision .agents/decisions/261223_052414-configurations-that-ran.md#which-configuration-a-new-instance-gets
 */
function nextConfig({ declared, config }: Slot, source: string): unknown {
  return source === declared.source ? declared.config : config;
}

/**
 * Whether a reload leaves a device as it runs: a reload of the hot-plug devices alone compares only
 * the devices of hot-plug files with their builds. The fixed instances, and the copies of fixed
 * models that hot-plug devices own, keep their form and the firmware that they run, which may
 * differ from instance to instance of one file, as after a rollback.
 *
 * @decision .agents/decisions/261121_065823-hot-plug-directories.md#when-changes-apply
 * @decision .agents/decisions/261211_025602-chassis-details.md#a-change-of-form
 */
function keeps({ name }: Slot, change: Change | undefined): boolean {
  return change !== undefined && !change.compared.has(name);
}

/**
 * The file that a reload has a device run: the manifest's for one that it compares with that, since
 * the device can fall back to another one until its turn comes.
 *
 * @decision .agents/decisions/261223_052414-configurations-that-ran.md#when-a-change-is-tried-again
 */
function fileFor({ name, declared, source }: Slot, change: Change | undefined): string {
  return (change?.compared.has(name) ? declared.source : undefined) ?? source;
}

/** Whether two configurations are the same, by their contents. */
function sameConfig(one: unknown, other: unknown): boolean {
  return Bun.deepEquals(one, other, true);
}

/** Whether a device has another form, or another configuration, than the manifest gives it. */
function differs({ form, config, declared }: Pick<Slot, "form" | "config" | "declared">): boolean {
  return form !== declared.form || !sameConfig(config, declared.config);
}

/** What a device runs, as its known-good firmware. */
function ranAs({ firmware, form, config, fru, wiring }: Slot): KnownGood {
  return { firmware, ran: { form, config, fru, wiring } };
}

/** The needs of a device, or of an earlier run of one, that are wired. */
function usesOf(run: Pick<Wired, "fru" | "wiring"> | undefined): Use[] {
  return [...(run?.wiring ?? [])].flatMap(([need, wire]) => {
    const info = run?.fru.needs[need];
    return info === undefined ? [] : [{ ...wire, need, info }];
  });
}

function cantTurn(name: string, need: string, { provider, port }: Wire): RackError {
  const turn = `${name}.${need} can't turn to ${provider}.${port}`;
  return new RackError("RACK_SWAP_REJECTED", `${turn}: ${provider} is down`);
}

/** Whether a device is faulted, or crashed, and is down until its fallback, which waits for its turn. */
function servesNobody({ state, installed, busy }: Slot): boolean {
  return state === "faulted" || (state === "resetting" && installed === null && !busy);
}

/** A probation, which the devices that fall back together share. */
interface Probation {
  /** When it ends, in milliseconds since the epoch. */
  until: number;
  timer: LongTimer | undefined;
  /** The devices, also those of an update that brought them their known-good firmware. */
  group: readonly Slot[];
}

/**
 * A failure while an executable's rack starts that a device's outside file caused, which its
 * packaged firmware may not have.
 *
 * @decision .agents/decisions/261120_011627-single-executables.md#falling-back
 */
class OutsideFailure extends Error {
  /**
   * @param source The device file.
   * @param failure What the start would have failed with.
   * @param from The hash of the outside file's firmware; `null` when it didn't build.
   */
  constructor(
    readonly source: string,
    readonly failure: RackError,
    readonly from: string | null,
  ) {
    super(failure.message);
  }
}

/** Why firmware that loaded declares no needs: they can't be computed from its configuration. */
class NeedsFailure extends RackError {}

/** Why a device file runs its packaged firmware after a start in an executable. */
interface Fallen {
  failure: RackError;
  /** The hash of the outside file's firmware; `null` when it didn't build. */
  from: string | null;
}

/** Whether two firmwares declare the same model, height, priority, needs, and ports. */
function sameDeclarations(a: Fru, b: Fru): boolean {
  const declared = (fru: Fru) => ({
    model: fru.model,
    height: fru.height,
    priority: fru.priority,
    needs: fru.needs,
    provides: fru.provides,
  });
  return Bun.deepEquals(declared(a), declared(b));
}

/** What an update runs for: its cause and start time, and for a fallback, the crash. */
interface UpdateContext {
  cause: UpdateCause;
  started: number;
  /** For a fallback, the crash that caused it, as the JSON text of its reported form. */
  crash?: string;
}

/**
 * The cause of the update in progress. It travels with the operation through every await, so
 * a fallback that a crash starts in the middle of a reload keeps its own cause.
 */
const updates = new AsyncLocalStorage<UpdateContext>();

/** Shared by the records of one group replacement. */
interface GroupKey {
  /** `seq` of the group's first record, once it has one. */
  seq?: number;
  devices: readonly string[];
}

/** One device of a replacement, with the firmware it gets. */
interface Member {
  slot: Slot;
  firmware: Firmware;
  /** Absolute path of the device file the firmware was built from. */
  source: string;
  /** The form in which its new instance starts; the slot takes it once it installs that one. */
  form: Form;
  /** The configuration with which it starts; the slot takes it as it takes the form. */
  config: unknown;
  /** Whether it stays wired as it runs, whatever the last change planned for it. */
  staysWired?: boolean;
}

/** What a replacement takes along, and what it does first. */
interface Group {
  /** The device itself first, then those that it takes along. */
  members: Member[];
  /** What the members give and need with the firmware that they get, by name. */
  frus: ReadonlyMap<string, Fru>;
  /** The devices that stay as they are, whose needs turn to another provider first. */
  turns: ReadonlyMap<Slot, Map<string, Wire>>;
}

/** What a slot had before a cold replacement, to restore it when the replacement fails. */
interface SlotRecord {
  /** It had an instance, alive or not, to start again. */
  running: boolean;
  /** Its state: for one without an instance, `faulted`, or `resetting` when it is to come back. */
  state: SlotState;
  fields: Pick<
    Slot,
    "firmware" | "fru" | "model" | "height" | "wiring" | "source" | "form" | "config"
  >;
}

/** A stuck `chassis` child, as the rack's messages name it: by its process id, when known. */
function processOf(stuck: Stuck): string {
  return stuck.pid === undefined ? "the bridge" : `process ${stuck.pid}`;
}

/**
 * The order in which the members of a group start: that of their slots, but each after those that
 * its needs are wired to, since the slots can be those of firmware with other needs.
 */
function startOrder(
  members: readonly Member[],
  wiresOf: (member: Member) => ReadonlyMap<string, Wire>,
): Member[] {
  const waiting = [...members];
  const order: Member[] = [];
  while (waiting.length > 0) {
    const waits = (member: Member) =>
      [...wiresOf(member).values()].some((wire) =>
        waiting.some((other) => other !== member && other.slot.name === wire.provider),
      );
    // Members that need each other start in the order of their slots.
    const next = waiting.findIndex((member) => !waits(member));
    order.push(...waiting.splice(Math.max(next, 0), 1));
  }
  return order;
}

/** The device of a booted instance, as that one declares and is wired. */
function wiredOf({ slot, fru, wiring }: Instance): Wired {
  return { name: slot, fru: fru as Fru, wiring };
}

/** What a slot holds once an instance of `firmware` is installed in it. */
function fieldsOf(instance: Instance, firmware: Firmware, source: string): SlotRecord["fields"] {
  const { form, config, wiring } = instance;
  const fru = instance.fru as Fru;
  return { firmware, fru, model: fru.model, height: fru.height, wiring, source, form, config };
}

function snapshotOf(slot: Slot): SlotRecord {
  const { firmware, fru, model, height, wiring, source, form, config } = slot;
  return {
    running: slot.installed !== null,
    state: slot.state,
    fields: { firmware, fru, model, height, wiring, source, form, config },
  };
}

/** Describes why a provided port no longer serves a need. */
function misfit(
  user: string,
  provider: string,
  portName: string,
  port: ConnectorInfo | undefined,
  need: ConnectorInfo | undefined,
): string {
  if (port === undefined) {
    return `${user} uses ${provider}.${portName}, which the new firmware does not provide`;
  }
  return `${user} needs ${need?.id}; the new ${provider}.${portName} is ${port.id} with members ${Object.keys(port.members).join(", ")}`;
}

/** Whether a provided port still serves a need: the same connector, with every member it uses. */
function fits(port: ConnectorInfo | undefined, need: ConnectorInfo | undefined): boolean {
  if (need === undefined) return true;
  return port !== undefined && port.id === need.id && covers(port, need);
}

/** Where a device of a target layout sits, and what it is made from. */
interface TargetDevice {
  u: number;
  /** Absolute path of the device file. */
  source: string;
  config: unknown;
  /**
   * The form in which the device starts when it arrives: the one that a placed rack's spec gives
   * it, or a scanned rack's model's; `undefined` for `sled`.
   */
  form?: Form | undefined;
  /** For a copy, the instance whose `own` need it serves. */
  owner?: string | undefined;
  /** A hot-plug device, or a copy that one owns. */
  hotplug?: boolean;
  /** For a hot-plug instance, the file of the hot-plug device of its group. */
  hotplugSource?: string;
}

/** A layout to move a running rack to. */
interface Target {
  devices: ReadonlyMap<string, TargetDevice>;
  patch: ReadonlyArray<readonly [string, string]>;
  /** The plan of a scanned rack that the layout comes from. */
  plan: Plan | undefined;
  /** For a full scan of a scanned rack, the models that `devices` gave it. */
  models?: Map<string, ModelSource>;
  /**
   * For a reload of a scanned rack's hot-plug devices alone, whose fixed instances, and copies of
   * fixed models, keep the firmware and the form that they run: by file, the first fixed instance
   * that runs from it, whose firmware and form a copy that arrives gets.
   */
  running?: ReadonlyMap<string, Slot>;
}

/** A change of layout in progress. */
interface Change {
  target: Target;
  /** Devices that are down, and start again since the manifest changed their configuration or form. */
  forced: Set<string>;
  /**
   * Devices that stay, and whose firmware, form, and configuration the reload compares with the
   * manifest's.
   */
  compared: Set<string>;
  /** Devices that leave, unplugged once nothing uses them. */
  leaving: Slot[];
  /** Devices that arrive, from the bottom up. */
  arriving: [name: string, device: TargetDevice][];
  /** The files of the hot-plug devices whose groups failed to plug, which are left out whole. */
  failedGroups: Set<string>;
}

/**
 * How a step of a reload goes on: only when it needs no other step and stops no other device, also
 * together with the devices that it needs, or without waiting any more, so that it fails when it
 * can't.
 */
type Going = "alone" | "together" | "for good";

/** What an operation is to replace a device with. */
interface Coming {
  member: Member;
  /** What its new firmware gives and needs. */
  fru: Fru;
}

/** A plug or a replacement that a reload has to make. */
interface Step {
  plugs: boolean;
  /** @returns Its results, or `undefined` when it can't go on so yet. */
  go(how: Going): Promise<ReloadResult[] | undefined>;
}

/** A device to boot into a slot. */
interface Entry {
  u: number;
  spec: SlotSpec;
  /** Absolute path of the device file. */
  source: string;
  /** A hot-plug device, or a copy that one owns. */
  hotplug?: boolean;
  /** For a hot-plug instance, the hot-plug device of its group: itself, or its owner. */
  group?: string;
  /** For a copy, the instance whose `own` need it serves. */
  owner?: string | undefined;
}

/** A device file that a directory of `devices` holds, or that a spec there names. */
interface ScannedFile {
  source: string;
  /** What its spec gives: the configuration, the model's name, and the form. */
  config: unknown;
  variant: string | undefined;
  given: Form | undefined;
}

/** A device file that a scan read, in the form of the file, with what its firmware declares. */
interface ReadFile extends ScannedFile {
  form: Form;
  /** Its key, the one that `rack compile` gives it, which chassis paths cover. */
  key: string;
  firmware: Firmware;
  fru: Fru;
}

/**
 * A model of a scanned rack: what it declares, its file, its default configuration, and the form
 * of its file, in which every instance of the model starts.
 */
interface ModelSource {
  type: PlanType;
  source: string;
  config: unknown;
  /** A `slot()` spec named it, rather than a directory scan alone. */
  explicit: boolean;
  form: Form;
  /** The key of its file, the one that `rack compile` gives it, which chassis paths cover. */
  key: string;
}

/**
 * The models that the device files of a scan give, keyed by name.
 *
 * @throws RackError `RACK_MANIFEST` when two files declare one model.
 */
function modelsOf(files: readonly ReadFile[]): Map<string, ModelSource> {
  const models = new Map<string, ModelSource>();
  for (const item of files) {
    const name = item.variant ?? item.fru.model;
    const explicit = item.variant !== undefined || item.config !== undefined;
    const existing = models.get(name);
    if (existing !== undefined) {
      // A file that a directory scan finds and a spec also names is one model; the spec's
      // configuration wins.
      if (existing.source === item.source && !(existing.explicit && explicit)) {
        if (explicit) models.set(name, { ...existing, config: item.config, explicit });
        continue;
      }
      throw new RackError(
        "RACK_MANIFEST",
        `two device files declare model ${name}: ${existing.source} and ${item.source}`,
      );
    }
    const { fru } = item;
    models.set(name, {
      type: {
        name,
        height: fru.height,
        priority: fru.priority,
        needs: fru.needs,
        provides: fru.provides,
      },
      source: item.source,
      config: item.config,
      explicit,
      form: item.form,
      key: item.key,
    });
  }
  return models;
}

/** How a plan file compares with the plan the devices give now. */
export type PlanFileState = "missing" | "fits" | "reordered" | "differs";

/** What {@link planRack} reports. */
export interface PlanReport {
  /** The plan in the format of the plan file; for a rack placed by hand, its layout. */
  text: string;
  /** Models of a scanned rack that nothing uses. */
  unused: string[];
  /** For a scanned rack: its plan file, and how the file compares with the plan. */
  file: { path: string; state: PlanFileState; differences: string[] } | undefined;
  /** The hot-plug instances, as lines of a plan file with the slots that they would take. */
  hotplug: string[];
  /** The hot-plug files that can't run, by their path in the base directory, with why. */
  leftOut: { path: string; reason: string }[];
}

/**
 * Works out a rack's plan without starting it: builds, boots, and wires every device as
 * `start()` would, with the manifest's options too, then terminates them. Used by `rack plan`.
 *
 * @param manifest A manifest created by `rack()`.
 * @param options Start options; `plan` is ignored.
 * @param write Write the plan file of a scanned rack.
 * @returns The plan, and how an existing plan file compares with it.
 * @throws RackError like `start()`.
 * @decision .agents/decisions/261116_233919-automatic-assembly.md#commands-and-management
 */
export async function planRack(
  manifest: RackManifest,
  options: StartOptions = {},
  write = false,
): Promise<PlanReport> {
  if (!isRackManifest(manifest)) {
    throw new RackError("RACK_MANIFEST", "planRack() requires a manifest created by rack()");
  }
  return new Rack(manifest, { ...options, plan: false }).dryRun(write);
}

/**
 * Builds a device file and reads what it declares, its model, height, needs, and ports, without
 * starting a rack: the firmware loads once, in the form that `form` gives, in a Worker, or in a
 * child process of its own, which ends after. Not exported from `racku`; the bench uses it, and
 * then starts the device's rack, which warns that it runs as process 1 at the device's boot, so
 * this reading doesn't, and a bench warns once, as a rack does at each start.
 *
 * @param source The device file: a path relative to `options.baseDir`, or a `file:` URL.
 * @param config The configuration that needs computed from the configuration come from.
 * @param options Start options; the base directory, logger, and `hookTimeout` apply.
 * @param form The form of the device, which its code loads in.
 * @returns The device's FRU data.
 * @throws RackError `RACK_MANIFEST` when the file doesn't build or load as a device.
 * @decision .agents/decisions/261118_173457-device-test-bench.md#stubs
 * @decision .agents/decisions/261210_082430-chassis-form.md#executables-and-the-bench
 */
export async function describeDevice(
  source: string | URL,
  config: unknown,
  options: StartOptions = {},
  form: Form = "sled",
): Promise<Fru> {
  const empty = rackManifest("describe", { slots: {} });
  return new Rack(empty, { ...options, plan: false }).describeFile(source, config, form);
}

/** The wiring of a plan, as patches. */
function patchesOf(plan: Plan): (readonly [string, string])[] {
  return plan.instances.flatMap((instance) =>
    Object.entries(instance.wiring).map(
      ([need, wire]) => [`${instance.name}.${need}`, `${wire.provider}.${wire.port}`] as const,
    ),
  );
}

/**
 * Lists the device files below a directory: `.ts`, `.tsx`, `.js`, and `.mjs` files at any depth,
 * skipping `node_modules` and names that start with `_` or `.`.
 *
 * @decision .agents/decisions/261116_233919-automatic-assembly.md#scanned-manifests
 */
export async function deviceFiles(dir: string): Promise<string[]> {
  let entries: Dirent[];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (error) {
    throw new RackError("RACK_MANIFEST", `cannot scan ${dir}: ${messageOf(error)}`);
  }
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const files: string[] = [];
  for (const entry of entries) {
    const { name } = entry;
    if (name === "node_modules" || name.startsWith("_") || name.startsWith(".")) continue;
    const path = join(dir, name);
    if (entry.isDirectory()) files.push(...(await deviceFiles(path)));
    else if (entry.isFile() && /\.(ts|tsx|js|mjs)$/.test(name) && !name.endsWith(".d.ts")) {
      files.push(path);
    }
  }
  return files;
}

/** A device file of a scanned rack, as {@link formsOf} takes it. */
export interface FoundFile {
  /** The path of the file as the rack reached it, by which an error names the file. */
  readonly source: string;
  /**
   * The key of the file, the one that `rack compile` gives it, the same by whatever path the rack
   * reached it: under `bun`, its real path from the base directory's, and in an executable the key
   * that the executable packaged it under.
   */
  readonly key: string;
  /**
   * The form that a spec of the file in `devices` gives it; `undefined` for a file that a
   * directory gives, and for a spec that gives none.
   */
  readonly form: Form | undefined;
}

/**
 * The form of each device file of a scanned rack: `chassis` when a chassis path covers the file, or
 * when a spec of it gives `form: "chassis"`, and `sled` otherwise. The specs of a file and the
 * chassis paths give the file one form, which every model of the file, and every instance of a
 * model, has. A chassis path covers a file whose key, the one that `rack compile` gives it, is the
 * path or lies under it, by whole names, and `.` covers every file whose key places it in the app:
 * a file that the key places in `node_modules` or outside the base directory, such as one of
 * racku's standard devices, lies in no chassis path, and only its spec gives its form.
 *
 * @param found The files, by their keys, with the forms of their specs.
 * @param chassis The chassis paths, relative to the base directory, with `/` separators.
 * @returns The form of each file, in the order of `found`.
 * @throws RackError `RACK_MANIFEST`, naming the file, when the specs of one file give it different
 *   forms, whether a chassis path covers it or not, and when a spec gives `form: "sled"` to a file
 *   that a chassis path covers.
 * @decision .agents/decisions/261210_082430-chassis-form.md#declaring-the-form
 * @decision .agents/decisions/261211_025602-chassis-details.md#forms-in-a-scanned-rack
 * @decision .agents/decisions/261211_025602-chassis-details.md#what-a-chassis-path-covers
 */
export function formsOf(found: readonly FoundFile[], chassis: readonly string[]): Form[] {
  const specs = new Map<string, FoundFile>();
  for (const file of found) {
    if (file.form === undefined) continue;
    const other = specs.get(file.key);
    if (other === undefined) specs.set(file.key, file);
    else if (other.form !== file.form) {
      throw new RackError(
        "RACK_MANIFEST",
        `${file.source}: its specs in devices give it both forms, sled and chassis, and every model of a file runs in the file's form`,
      );
    }
  }
  return found.map((file) => {
    const covering = coveringPath(file.key, chassis);
    const spec = specs.get(file.key);
    if (covering !== undefined && spec?.form === "sled") {
      throw new RackError(
        "RACK_MANIFEST",
        `${spec.source}: a spec in devices gives it form "sled", but the chassis path ${covering} covers it`,
      );
    }
    return covering !== undefined || spec?.form === "chassis" ? "chassis" : "sled";
  });
}

/**
 * The first chassis path that covers the device file of key `key`, if any: one that is the key or
 * holds it, by whole names, or `.`. A key with `~/`, which places a file in `node_modules` or
 * outside the app, lies in none.
 *
 * @decision .agents/decisions/261211_025602-chassis-details.md#what-a-chassis-path-covers
 */
function coveringPath(key: string, chassis: readonly string[]): string | undefined {
  if (key.startsWith("~/")) return undefined;
  return chassis.find((path) => path === "." || key === path || key.startsWith(`${path}/`));
}

/**
 * Fails a call from outside the rack while the rack is not running. The call still takes the
 * buffers that it transfers and its streams, as every call does whatever its outcome.
 *
 * @decision .agents/decisions/261116_213839-transfer-and-shared-buffers.md#transfer
 */
function refuse(where: string, input: unknown, options: CallOptions): Promise<never> {
  cancelStreams(input, new RackError("RACK_CANCELLED", `${where}: the rack is not running`));
  try {
    const transfer = transferList(options.transfer, where);
    if (transfer !== undefined) detach(transfer);
  } catch (error) {
    return Promise.reject(error);
  }
  return Promise.reject(new RackError("RACK_LINK_DOWN", "the rack is not running"));
}

function newSlot({ u, config, firmware, instance, hotplug, owner, declared }: Booted): Slot {
  const fru = instance.fru as Fru;
  return {
    form: instance.form,
    declared: declared ?? { form: instance.form, config, source: firmware.source },
    name: fru.name,
    u,
    height: fru.height,
    model: fru.model,
    source: firmware.source,
    config,
    firmware,
    fru,
    wiring: new Map(),
    installed: instance,
    state: "swapping",
    busy: false,
    held: false,
    queue: [],
    unfinished: 0,
    crashes: [],
    longestWatchdog: 0,
    error: undefined,
    removed: false,
    leaving: false,
    owner,
    reset: undefined,
    retiring: undefined,
    fellBack: false,
    turned: 0,
    ported: 0,
    startsServed: false,
    waits: [],
    failed: Math.min(instance.began, performance.now()),
    tried: 0,
    lacks: new Set(),
    was: undefined,
    next: undefined,
    hotplug: hotplug === true,
  };
}

/**
 * Whether a device was below another one before the change that runs now: neither while no change
 * runs, nor when the change brought one of them.
 */
function wasBelow(
  { was: lower = Number.POSITIVE_INFINITY }: Slot,
  { was: upper = 0 }: Slot,
): boolean {
  return lower < upper;
}

/** Whether a device is being unplugged, or was: a device that is to leave serves until then. */
function gone(slot: Slot): boolean {
  return slot.removed && !slot.leaving;
}

/** Whether an instance has listeners that don't listen. */
function silent(instance: Instance): boolean {
  return instance.listenerReports.some((report) => !report.listening);
}

/** Whether an instance listens on a port, or `undefined` when none of its listeners has it. */
function listensAt(instance: Instance, port: number): boolean | undefined {
  return instance.listenerReports.find(({ url }) => portOf(url) === port)?.listening;
}

/** Gives a slot an instance, or takes its, and notes when the device goes down or comes back. */
function fill(slot: Slot, instance: Instance | null): void {
  if ((slot.installed === null) !== (instance === null)) slot.turned = performance.now();
  slot.installed = instance;
}

/**
 * Whether a swap or a reset starts or ends an instance of a device, so that nothing else may. A
 * reset that waits for a provider does neither.
 */
function engaged(slot: Slot): boolean {
  return slot.busy && slot.waits.length === 0;
}

/** The address of the port that a wire leads to. */
function addressOf(wire: Wire | undefined): string | undefined {
  return wire && `${wire.provider}.${wire.port}`;
}

/** The wire to the port at an address. */
function wireTo(address: string): Wire {
  const { device, port } = parseAddress(address);
  return { provider: device, port };
}

/** The ports of a device that a need of `info` can use. */
function portsFor(fru: Fru, info: NeedInfo): string[] {
  return Object.keys(fru.provides).filter((port) => fits(fru.provides[port], info));
}

function covers(provider: ConnectorInfo, need: ConnectorInfo): boolean {
  return Object.entries(need.members).every(([member, kind]) => provider.members[member] === kind);
}

function requireCover(
  where: string,
  target: string,
  provider: ConnectorInfo,
  need: ConnectorInfo,
): void {
  const missing = Object.entries(need.members)
    .filter(([member, kind]) => provider.members[member] !== kind)
    .map(([member]) => member);
  if (missing.length > 0) {
    throw new RackError(
      "RACK_MANIFEST",
      `${where} -> ${target}: the provider lacks ${missing.join(", ")}`,
    );
  }
}

function resolveSource(source: string | URL, baseDir: string): string {
  if (source instanceof URL) return Bun.fileURLToPath(source);
  return resolvePath(baseDir, source);
}

function asRackError(error: unknown): RackError {
  if (error instanceof RackError) return error;
  return new RackError("RACK_DEVICE_FAULT", messageOf(error));
}

/** A path's real one, or the path itself when that can't be read, such as a missing file's. */
function realOf(path: string): Promise<string> {
  return realpath(path).catch(() => path);
}

/** The path that names a file, and its real one. */
async function pathsOf(path: string): Promise<FilePaths> {
  return [path, await realOf(path)];
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * The message of an error that a device file's instance failed with, naming the file once: the
 * instance's own errors, such as its end or a timeout, name its slot, which is the file while the
 * device has no name, as when the rack reads what the file declares, and the Worker host's refusal
 * of a file that isn't a device names the file.
 *
 * @param source The device file, as the instance's firmware names it.
 * @param message The error's message.
 */
function namingFile(source: string, message: string): string {
  if (message.startsWith(`${source}: `) || message.startsWith(`${source} `)) return message;
  return `${source}: ${message}`;
}

function codeOf(error: unknown): string {
  return error instanceof RackError ? error.code : "RACK_DEVICE_FAULT";
}

/** A hot-plug file that can't run, and why. */
interface LeftOutFile {
  reason: string;
  code: string;
}

async function isDirectory(path: string): Promise<boolean> {
  return stat(path).then(
    (info) => info.isDirectory(),
    () => false,
  );
}

/**
 * The hot-plug device of each hot-plug instance's group: the device itself, or the device that
 * owns the copy, through copies of copies.
 */
function groupsOf(instances: readonly RunningInstance[]): Map<string, string> {
  const owners = new Map(instances.map((instance) => [instance.name, instance.owner]));
  const groups = new Map<string, string>();
  for (const instance of instances) {
    if (!instance.hotplug) continue;
    let root = instance.name;
    for (let owner = owners.get(root); owner !== undefined; owner = owners.get(root)) root = owner;
    groups.set(instance.name, root);
  }
  return groups;
}

/**
 * The key a description of firmware is kept under: its hash, and the configuration it was
 * described with; `undefined` for a configuration that has no plain-text form, which isn't kept.
 */
function describedKey(firmware: Firmware, config: unknown): string | undefined {
  if (config === undefined) return firmware.hash;
  try {
    return `${firmware.hash} ${JSON.stringify(config)}`;
  } catch {
    // Not plain data, such as a BigInt: the firmware is described again each time.
    return undefined;
  }
}
