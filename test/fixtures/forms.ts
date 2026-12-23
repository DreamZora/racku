/**
 * The switch of the parity run: in a pass, the racks that `useRacks()` starts run their devices
 * `chassis`, or `chassis` and `sled` in turn, and checks hold each instance that powers on to the
 * form that the switch gave its device.
 *
 * - {@link readTestForm} reads the pass that `RACKU_TEST_FORM` sets, which `app.ts` reads once.
 * - {@link convertRack}, {@link convertPlug}, and {@link convertReload} give each device that a
 *   test mounts the form of the pass, and leave a rack that states a form as its test wrote it.
 * - {@link wrongSlot} and {@link checkAtEvent} check what `status()` reports against the form that
 *   the switch recorded for each device.
 * - {@link CheckedRack} records the forms of one rack, wraps its `plug()` and `reload()`, and
 *   checks it after each start, plug, and reload, at each `power` event whose state is `on`, and
 *   when the test ends.
 * - {@link useFormSwitch} registers the hooks that stop a test's racks and report what the checks
 *   kept: from a callback of `onTestFinished()`, which Bun runs once every `afterEach` hook of the
 *   test has run, and from `afterAll` for a test whose callback didn't run.
 *
 * Unlike `app.ts`, this module removes no firmware when it loads, so that a fixture file that
 * `bun test` runs in a test of the switch can register its hooks around a stub of a rack's handle.
 *
 * @decision .agents/decisions/261211_024803-chassis-parity-in-ci.md#the-switch
 * @decision .agents/decisions/261211_024803-chassis-parity-in-ci.md#what-runs-again
 */
import { afterAll, afterEach, beforeEach, onTestFinished } from "bun:test";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type RackEvent,
  type RackHandle,
  type RackManifest,
  type RackSpec,
  type ReloadResult,
  rack,
  type SlotSpec,
  type SlotStatus,
  type StartOptions,
  slot,
} from "racku";
import { isRackManifest, isSlotSpec } from "../../src/manifest.ts";

/** The variable that sets the pass of a run of the suites. */
export const TEST_FORM_VARIABLE = "RACKU_TEST_FORM";

/**
 * A pass of the suites: `sled`, as `bun test` runs them; `chassis`, in which every device that the
 * switch reaches is `chassis`; or `alternate`, in which a placed rack's devices are `chassis` and
 * `sled` in turn, from the lowest slot, which is `chassis`.
 */
export type TestForm = "sled" | "chassis" | "alternate";

/** One of the parity run's two passes. */
export type Pass = Exclude<TestForm, "sled">;

/** A device's form. */
export type Form = "sled" | "chassis";

const TEST_FORMS: readonly string[] = ["sled", "chassis", "alternate"];

/**
 * How long the hook that stops a test's racks may take, in ms. bun:test gives a hook 5 s, while
 * the thread of a device that holds millions of values can take longer than that to end, for which
 * the rack waits up to its `hookTimeout`, 30 s by default.
 */
const STOP_MS = 60_000;

/**
 * Reads the pass that `RACKU_TEST_FORM` sets.
 *
 * @param value The variable's value; `undefined` when it is unset.
 * @returns `sled` when the variable is unset, and its value otherwise.
 * @throws Error naming the variable and its values, for any other value, so that every file of
 *   the run fails as `app.ts` loads.
 */
export function readTestForm(value: string | undefined): TestForm {
  if (value === undefined) return "sled";
  if (TEST_FORMS.includes(value)) return value as TestForm;
  throw new Error(
    `${TEST_FORM_VARIABLE} must be unset, sled, chassis, or alternate, not ${JSON.stringify(value)}`,
  );
}

/**
 * The form that a pass gives a device by its place among a rack's slots.
 *
 * @param pass The pass.
 * @param index The place, from 0 for the lowest slot.
 * @returns `chassis` in the chassis pass; in the alternating pass, `chassis` and `sled` in turn.
 */
export function formOfPlace(pass: Pass, index: number): Form {
  return pass === "chassis" || index % 2 === 0 ? "chassis" : "sled";
}

/** What the switch gave one device of a placed rack, and the spec that mounted it. */
export interface GivenSlot {
  form: Form;
  /** The spec's source, resolved: an absolute path, or a URL's `href`. */
  source: string;
  /** The name that the spec gave the device, if it gave one. */
  name: string | undefined;
}

/**
 * What the switch gave a rack: for a scanned rack, `chassis` for every device; for a placed rack,
 * the form that it gave each slot's spec, by the slot.
 */
export type Given =
  | { readonly kind: "scanned" }
  | { readonly kind: "placed"; readonly slots: ReadonlyMap<number, GivenSlot> };

/** A rack as the switch starts it. */
export interface Conversion {
  /** The spec to start the rack with. */
  spec: RackSpec;
  /**
   * The forms that the switch gave its devices; `undefined` for a rack that it leaves as its test
   * wrote it, and doesn't check: one that states a form, or that the manifest refuses.
   */
  given: Given | undefined;
}

/**
 * The key by which a reload finds the running device that an unnamed spec mounted: the spec's
 * source, resolved against the base directory, as the rack resolves it.
 */
export function sourceKey(source: string | URL, baseDir: string): string {
  if (source instanceof URL)
    return source.protocol === "file:" ? fileURLToPath(source) : source.href;
  return resolve(baseDir, source);
}

/** A spec made again with `slot()` and a form; `undefined` when `slot()` refuses it. */
function withForm(spec: SlotSpec, form: Form): SlotSpec | undefined {
  try {
    return slot(spec.source, { name: spec.name, config: spec.config, form });
  } catch {
    // A spec that slot() refuses, which only a spec made by hand can be, is the manifest's to
    // refuse, as it would on sled: the rack stays as its test wrote it.
    return undefined;
  }
}

/** Whether a spec among a scanned rack's devices states a form. */
function specStatesForm(devices: ReadonlyArray<string | SlotSpec>): boolean {
  return devices.some((entry) => isSlotSpec(entry) && entry.form !== undefined);
}

/** A scanned rack's devices, each spec `chassis`; `undefined` when `slot()` refuses one. */
function chassisDevices(
  devices: ReadonlyArray<string | SlotSpec>,
): Array<string | SlotSpec> | undefined {
  const converted: Array<string | SlotSpec> = [];
  for (const entry of devices) {
    if (!isSlotSpec(entry)) {
      converted.push(entry);
      continue;
    }
    const made = withForm(entry, "chassis");
    if (made === undefined) return undefined;
    converted.push(made);
  }
  return converted;
}

/**
 * Gives each device of a rack the form of a pass, before the rack starts:
 * - a placed rack's slot specs, the standard devices' included, are made again with `slot()` and
 *   the form, by their places among the rack's slots;
 * - a scanned rack gets the chassis path `.`, which covers the device files of its base
 *   directory, and each spec in its `devices` gets `chassis`, which reaches the files that no
 *   path covers, such as the standard devices'. Its plan places its devices only as it starts, so
 *   a scanned rack is `chassis` in both passes.
 *
 * A rack that states a form tests forms itself: in the options of a spec, or, in a scanned rack,
 * with `chassis`, whose empty list states `sled` for the files that no spec names. One that the
 * manifest refuses fails as it does on `sled`. Both stay as their tests wrote them, and aren't
 * checked.
 *
 * @param spec The rack's spec, as the test gives it to `useRacks()`.
 * @param pass The pass.
 * @param baseDir The rack's base directory, which resolves the specs' sources.
 * @returns The spec to start, and the forms that the switch gave.
 */
export function convertRack(spec: RackSpec, pass: Pass, baseDir: string): Conversion {
  const unchanged: Conversion = { spec, given: undefined };
  try {
    rack("test", spec);
  } catch {
    // The manifest refuses the rack, as it does on sled.
    return unchanged;
  }
  if (spec.devices !== undefined) {
    if (spec.chassis !== undefined || specStatesForm(spec.devices)) return unchanged;
    const devices = chassisDevices(spec.devices);
    if (devices === undefined) return unchanged;
    return { spec: { ...spec, devices, chassis: ["."] }, given: { kind: "scanned" } };
  }
  const placed = Object.entries(spec.slots)
    .map(([key, value]) => ({ u: Number(key), spec: value }))
    .sort((a, b) => a.u - b.u);
  if (placed.some((entry) => entry.spec.form !== undefined)) return unchanged;
  const slots: Record<number, SlotSpec> = {};
  const given = new Map<number, GivenSlot>();
  for (const [index, entry] of placed.entries()) {
    const form = formOfPlace(pass, index);
    const made = withForm(entry.spec, form);
    if (made === undefined) return unchanged;
    slots[entry.u] = made;
    given.set(entry.u, {
      form,
      source: sourceKey(entry.spec.source, baseDir),
      name: entry.spec.name,
    });
  }
  return { spec: { ...spec, slots }, given: { kind: "placed", slots: given } };
}

/** What the switch does with a spec that a test plugs. */
export type PlugConversion =
  /** It plugs `spec`, whose device takes `given`. */
  | { spec: SlotSpec; given: GivenSlot | "chassis" }
  /** The spec states a form, which the rack's start had to state. */
  | { spec: SlotSpec; given: "stated" }
  /** The rack refuses the spec, as it does on `sled`. */
  | { spec: unknown; given: undefined };

/**
 * Gives a device that a test plugs the form of the pass, when its spec states none: in a scanned
 * rack, `chassis`; in a placed rack, the form of its place among the rack's slots. Devices that
 * run keep their forms.
 *
 * @param u The slot that the test plugs the device into.
 * @param spec The spec, as the test gives it.
 * @param pass The pass.
 * @param kind Whether the rack is placed or scanned.
 * @param slots The slots of the devices that the rack holds, as `status()` reports them.
 * @param baseDir The rack's base directory.
 */
export function convertPlug(
  u: number,
  spec: unknown,
  pass: Pass,
  kind: Given["kind"],
  slots: readonly number[],
  baseDir: string,
): PlugConversion {
  if (!isSlotSpec(spec)) return { spec, given: undefined };
  if (spec.form !== undefined) return { spec, given: "stated" };
  if (kind === "scanned") {
    const made = withForm(spec, "chassis");
    return made === undefined ? { spec, given: undefined } : { spec: made, given: "chassis" };
  }
  const places = [...new Set([...slots, u])].sort((a, b) => a - b);
  const form = formOfPlace(pass, places.indexOf(u));
  const made = withForm(spec, form);
  if (made === undefined) return { spec, given: undefined };
  return {
    spec: made,
    given: { form, source: sourceKey(spec.source, baseDir), name: spec.name },
  };
}

/** What the switch knows of a device that runs: its form, and the spec that mounted it last. */
export type FormRecord = GivenSlot;

/** What the switch does with a manifest that a test reloads a rack with. */
export type ReloadConversion =
  | { manifest: RackManifest; given: Given }
  /** The manifest states a form, which the rack's start had to state. */
  | { manifest: RackManifest; given: "stated" }
  /** The rack refuses the manifest, as it does on `sled`. */
  | { manifest: unknown; given: undefined };

/**
 * Makes a manifest that a test reloads a rack with again, as {@link convertRack} makes a rack's
 * spec, and keeps the forms of the devices that run: a placed slot's spec that gives a name takes
 * the form of the running device of that name, and one that gives none, the form of the running
 * device whose spec had the same source and no name. Any other spec takes the form of its place
 * among the new manifest's slots, as a new device. A scanned manifest is `chassis` throughout.
 *
 * @param manifest The manifest, as the test gives it to `reload()`.
 * @param pass The pass.
 * @param records The forms of the devices that run, by name.
 * @param baseDir The rack's base directory.
 */
export function convertReload(
  manifest: unknown,
  pass: Pass,
  records: ReadonlyMap<string, FormRecord>,
  baseDir: string,
): ReloadConversion {
  if (!isRackManifest(manifest)) return { manifest, given: undefined };
  const { scan } = manifest;
  if (scan !== undefined) {
    // A manifest holds an empty list for a rack that gives no chassis paths too.
    if (scan.chassis.length > 0 || specStatesForm(scan.devices)) {
      return { manifest, given: "stated" };
    }
    const devices = chassisDevices(scan.devices);
    if (devices === undefined) return { manifest, given: undefined };
    return {
      manifest: rack(manifest.name, {
        size: manifest.size,
        devices,
        hotplug: [...scan.hotplug],
        chassis: ["."],
        roots: [...scan.roots],
        use: { ...scan.use },
        config: { ...scan.config },
      }),
      given: { kind: "scanned" },
    };
  }
  if (manifest.slots.some((entry) => entry.spec.form !== undefined)) {
    return { manifest, given: "stated" };
  }
  const running = [...records.entries()];
  const slots: Record<number, SlotSpec> = {};
  const given = new Map<number, GivenSlot>();
  for (const [index, entry] of manifest.slots.entries()) {
    const source = sourceKey(entry.spec.source, baseDir);
    const name = entry.spec.name;
    const kept =
      name !== undefined
        ? records.get(name)
        : running.find(([, { name, source: of }]) => name === undefined && of === source)?.[1];
    const form = kept?.form ?? formOfPlace(pass, index);
    const made = withForm(entry.spec, form);
    if (made === undefined) return { manifest, given: undefined };
    slots[entry.u] = made;
    given.set(entry.u, { form, source, name });
  }
  return {
    manifest: rack(manifest.name, {
      size: manifest.size,
      slots,
      patch: manifest.patch.map(([consumer, provider]) => [consumer, provider] as const),
    }),
    given: { kind: "placed", slots: given },
  };
}

/** How a slot names itself in a finding. */
function slotName(status: SlotStatus): string {
  return `slot U${status.u} "${status.name}"`;
}

/** What is wrong with a slot's form, without the slot's name; `undefined` when nothing is. */
function wrongForm(status: SlotStatus, form: Form): string | undefined {
  const reported: Form = status.form ?? "sled";
  if (reported !== form) return `reports ${reported}, where ${form} is recorded`;
  // A slot runs an instance while it reports a firmware: a chassis slot then has its child's id.
  if (form === "chassis" && status.firmware !== null) {
    const pid = status.pid;
    if (pid === undefined || !Number.isSafeInteger(pid) || pid <= 0) {
      return "reports chassis, as recorded, and runs an instance without a pid";
    }
  }
  if (form === "sled" && status.pid !== undefined) {
    return `reports sled, as recorded, with pid ${status.pid}`;
  }
  return undefined;
}

/**
 * Checks one slot of `status()` against the form that the switch recorded for its device.
 *
 * @param status The slot, as `status()` reports it.
 * @param form The form recorded for its device.
 * @returns What is wrong, naming the slot, the form that it reports, and the form recorded;
 *   `undefined` for a slot as the switch gave it.
 */
export function wrongSlot(status: SlotStatus, form: Form): string | undefined {
  const wrong = wrongForm(status, form);
  return wrong === undefined ? undefined : `${slotName(status)} ${wrong}`;
}

/**
 * Checks every slot of `status()`.
 *
 * @param slots What `status()` reports.
 * @param expected The form recorded for a slot's device; `undefined` when the switch has none.
 * @returns What is wrong with each slot, in order; a slot without a recorded form is wrong too.
 */
export function wrongSlots(
  slots: readonly SlotStatus[],
  expected: (status: SlotStatus) => Form | undefined,
): string[] {
  const found: string[] = [];
  for (const status of slots) {
    const form = expected(status);
    const wrong =
      form === undefined ? `${slotName(status)} has no form recorded` : wrongSlot(status, form);
    if (wrong !== undefined) found.push(wrong);
  }
  return found;
}

/**
 * Checks the slot of a device at a `power` event of it whose state is `on`, which the rack emits
 * only once it has installed the instance in the slot. The slot is wrong also when `status()`
 * lacks it, or reports another firmware than the event's: it then doesn't hold the instance that
 * powered on.
 *
 * @param slots What `status()` reports at the event.
 * @param event The event.
 * @param form The form recorded for the device.
 * @returns What is wrong, naming the slot, and the firmware that it reports and the event's when
 *   they differ; `undefined` for a slot as the switch gave it, with the event's firmware.
 */
export function checkAtEvent(
  slots: readonly SlotStatus[],
  event: { device: string; firmware: string },
  form: Form,
): string | undefined {
  const status = slots.find((entry) => entry.name === event.device);
  if (status === undefined) {
    return `status() lacks the slot of "${event.device}", whose instance of firmware ${event.firmware} powered on`;
  }
  const wrong: string[] = [];
  if (status.firmware !== event.firmware) {
    wrong.push(`reports firmware ${status.firmware}, where the power event has ${event.firmware}`);
  }
  const wrongOfForm = wrongForm(status, form);
  if (wrongOfForm !== undefined) wrong.push(wrongOfForm);
  return wrong.length === 0 ? undefined : `${slotName(status)} ${wrong.join(", and ")}`;
}

/**
 * What the checks at events and at a test's end keep for one test: for each device of a rack that
 * the test started, the first wrong slot that they find, and the number of later ones.
 */
export class Findings {
  readonly #found = new Map<string, { first: string; later: number }>();

  /**
   * Keeps a finding.
   *
   * @param device The rack's label and the device's name, which key what is kept.
   * @param finding What is wrong.
   */
  add(device: string, finding: string): void {
    const kept = this.#found.get(device);
    if (kept === undefined) this.#found.set(device, { first: finding, later: 0 });
    else kept.later++;
  }

  /** Whether nothing is kept. */
  get empty(): boolean {
    return this.#found.size === 0;
  }

  /** Each finding kept, with how many later checks found the slot wrong, and drops them all. */
  take(): string[] {
    const lines = [...this.#found.values()].map(({ first, later }) =>
      later === 0
        ? first
        : `${first} (and ${later} later ${later === 1 ? "check" : "checks"} found it wrong)`,
    );
    this.#found.clear();
    return lines;
  }
}

/** The error that reports what the checks found, for a pass. */
function formError(pass: Pass, lead: string, findings: readonly string[]): Error {
  return new Error(`the ${pass} pass: ${lead}:\n  ${findings.join("\n  ")}`);
}

/**
 * One rack that the switch reached: the form that it gave each device, kept by the device's name
 * and dropped when the device leaves the rack; the checks after the start, `plug()`, and
 * `reload()`, at each `power` event of a device whose state is `on`, and when the test ends; and
 * the handle that the test gets, the rack's own with `plug()` and `reload()` wrapped.
 */
export class CheckedRack {
  /** The handle that the test gets. */
  readonly handle: RackHandle;
  readonly #running: RackHandle;
  readonly #pass: Pass;
  readonly #kind: Given["kind"];
  readonly #baseDir: string;
  readonly #findings: Findings;
  readonly #label: string;
  readonly #records = new Map<string, FormRecord>();

  /**
   * @param running The rack's own handle, once its start has resolved.
   * @param pass The pass.
   * @param given The forms that the switch gave the rack's devices.
   * @param baseDir The rack's base directory.
   * @param findings Where the checks at events and at the test's end keep what they find: the
   *   store of the test that started the rack.
   * @param label How findings name the rack, such as `rack 1`.
   */
  constructor(
    running: RackHandle,
    pass: Pass,
    given: Given,
    baseDir: string,
    findings: Findings,
    label: string,
  ) {
    this.#running = running;
    this.#pass = pass;
    this.#kind = given.kind;
    this.#baseDir = baseDir;
    this.#findings = findings;
    this.#label = label;
    running.subscribe((event) => this.#onEvent(event));
    this.handle = Object.freeze({
      ...running,
      plug: (u: number, spec: SlotSpec) => this.#plug(u, spec),
      reload: (manifest?: RackManifest) => this.#reload(manifest),
    });
  }

  /**
   * Records the forms that the start gave the devices, from `status()`, and checks every slot.
   *
   * @param given The forms that the switch gave.
   * @throws Error naming each wrong slot, in the test, which fails it.
   */
  started(given: Given): void {
    this.#record(given);
    this.#checkNow("after the start");
  }

  /**
   * Checks every slot of the rack, when the test ends, before its racks stop, and keeps what it
   * finds. A rack that has stopped reports no slot.
   */
  checkAtEnd(): void {
    for (const status of this.#running.status()) {
      const form = this.#expected(status);
      const wrong =
        form === undefined ? `${slotName(status)} has no form recorded` : wrongSlot(status, form);
      if (wrong !== undefined) this.#keep(status.name, `when the test ended, ${wrong}`);
    }
  }

  /** The forms recorded by device name; none in a scanned rack, whose devices are all `chassis`. */
  get records(): ReadonlyMap<string, FormRecord> {
    return this.#records;
  }

  #expected(status: SlotStatus): Form | undefined {
    return this.#kind === "scanned" ? "chassis" : this.#records.get(status.name)?.form;
  }

  #keep(device: string, finding: string): void {
    this.#findings.add(`${this.#label} "${device}"`, `${this.#label}: ${finding}`);
  }

  /**
   * Records, for each device that `status()` lists, the form given to its spec. After a reload, a
   * device can sit at another slot than its spec's, so a spec goes by its name, or by its file.
   */
  #record(given: Given): void {
    // Every device of a scanned rack is chassis, by its record or without one.
    if (given.kind === "scanned") return;
    const slots = [...given.slots.values()];
    for (const { name, source } of this.#running.status()) {
      const key = sourceKey(source, this.#baseDir);
      const slot = slots.find((slot) =>
        slot.name === undefined ? slot.source === key : slot.name === name,
      );
      if (slot !== undefined) this.#records.set(name, slot);
    }
  }

  #checkNow(when: string): void {
    const found = wrongSlots(this.#running.status(), (status) => this.#expected(status));
    if (found.length > 0) throw formError(this.#pass, `${this.#label}, ${when}`, found);
  }

  #onEvent(event: RackEvent): void {
    // A device that leaves the rack loses its record, so that one that a later plug or reload
    // mounts under its name is checked as a new device.
    if (event.type === "swap" && event.action === "unplug" && event.error === undefined) {
      this.#records.delete(event.device);
      return;
    }
    if (event.type !== "power" || event.state !== "on") return;
    const form = this.#kind === "scanned" ? "chassis" : this.#records.get(event.device)?.form;
    // A device that no record names yet is being mounted by a plug or a reload, whose check
    // follows when it resolves.
    if (form === undefined) return;
    const wrong = checkAtEvent(this.#running.status(), event, form);
    if (wrong !== undefined) this.#keep(event.device, `at a power event, ${wrong}`);
  }

  async #plug(u: number, spec: SlotSpec): Promise<void> {
    const slots = this.#running.status().map((status) => status.u);
    const converted = convertPlug(u, spec, this.#pass, this.#kind, slots, this.#baseDir);
    if (converted.given === "stated") throw this.#statedLate(`plug(${u})`);
    await this.#running.plug(u, converted.spec as SlotSpec);
    if (converted.given === undefined) return;
    const given = converted.given;
    const plugged = this.#running.status().find((status) => status.u === u);
    if (plugged !== undefined && given !== "chassis") this.#records.set(plugged.name, given);
    this.#checkNow(`after plug(${u})`);
  }

  async #reload(manifest?: RackManifest): Promise<ReloadResult[]> {
    if (manifest === undefined) {
      const results = await this.#running.reload();
      this.#checkNow("after reload()");
      return results;
    }
    const converted = convertReload(manifest, this.#pass, this.#records, this.#baseDir);
    if (converted.given === "stated") throw this.#statedLate("the manifest of reload()");
    const results = await this.#running.reload(converted.manifest as RackManifest);
    if (converted.given === undefined) return results;
    this.#record(converted.given);
    this.#checkNow("after reload(manifest)");
    return results;
  }

  /**
   * The error of a plug or a reload that states a form, in a rack whose start stated none: the
   * rack started in the forms of the pass, so what its test checks of a change of form, or of the
   * device's form before it, isn't there to check.
   */
  #statedLate(what: string): Error {
    return new Error(
      `the ${this.#pass} pass: ${this.#label}: ${what} states a form, and the rack's start stated none, so its devices run in the forms of the pass. State the form where the rack starts: form in a slot's spec, such as "sled", or chassis in a scanned rack's, where [] states sled`,
    );
  }
}

/** The racks that one test started through the switch, and what their checks kept. */
class TestScope {
  readonly findings = new Findings();
  /** The number of racks the test started that the switch checks, which names them. */
  racks = 0;
}

/** Starts a rack for the switch: `start(rack("test", spec), options)`, or a stub in its tests. */
export type RackStarter = (spec: RackSpec, options: StartOptions) => Promise<RackHandle>;

/** A rack that a test started, which its test's `afterEach` stops. */
interface Started {
  running: RackHandle;
  checked: CheckedRack | undefined;
}

/**
 * Registers the hooks of the switch, and returns the function that starts racks through it. Call
 * it at the top level of a test file; `useRacks()` does.
 *
 * - On `sled`, it starts each rack as the test gives it, and an `afterEach` hook stops the test's
 *   racks, as `useRacks()` always did.
 * - In a pass, it gives each device its form, and checks the rack after its start, `plug()`, and
 *   `reload()`, which throw what they find; at each `power` event whose state is `on`; and when
 *   the test ends, in the `afterEach` hook before it stops the racks. The checks at events and at
 *   the test's end keep what they find for the test that started the rack. A callback that the
 *   switch registers with `onTestFinished()`, when the test starts its first rack, throws it once
 *   every `afterEach` hook of the test has run, after the racks have stopped and the file's own
 *   hooks have cleaned up. An `afterAll` hook throws what was kept for a test whose callback didn't
 *   run, as when an `afterEach` hook of it threw.
 *
 * The `afterEach` hook throws only when a rack's `stop()` does.
 *
 * @param pass The pass that `RACKU_TEST_FORM` sets.
 * @param starter Starts a rack from a spec, with options that hold its base directory.
 * @returns The function that starts a rack, and resolves with the handle that the test uses.
 */
export function useFormSwitch(
  pass: TestForm,
  starter: RackStarter,
): (spec: RackSpec, options: StartOptions) => Promise<RackHandle> {
  const started: Started[] = [];
  afterEach(async () => {
    const racks = started.splice(0);
    for (const { checked } of racks) checked?.checkAtEnd();
    await Promise.all(racks.map(({ running }) => running.stop()));
  }, STOP_MS);
  if (pass === "sled") {
    return async (spec, options) => {
      const running = await starter(spec, options);
      started.push({ running, checked: undefined });
      return running;
    };
  }

  const scopes: TestScope[] = [];
  let current: TestScope | undefined;
  beforeEach(() => {
    current = undefined;
  });
  afterAll(() => {
    const findings = scopes.splice(0).flatMap((scope) => scope.findings.take());
    if (findings.length > 0) {
      throw formError(
        pass,
        "slots that ran in other forms than the switch gave them, which tests whose afterEach hooks threw left",
        findings,
      );
    }
  });

  /** The scope of the running test, made as it starts its first rack, with its callback. */
  const scopeOfTest = (): TestScope => {
    if (current !== undefined) return current;
    const scope = new TestScope();
    current = scope;
    scopes.push(scope);
    // The callback drops what was kept for its own test; the afterAll hook takes the scopes
    // whose callbacks didn't run.
    const report = () => {
      scopes.splice(scopes.indexOf(scope), 1);
      const findings = scope.findings.take();
      if (findings.length > 0) {
        throw formError(pass, "slots that ran in other forms than the switch gave them", findings);
      }
    };
    try {
      onTestFinished(report);
    } catch {
      // Outside a test, such as in a hook, Bun takes no callback: the afterAll hook reports.
    }
    return scope;
  };

  return async (spec, options) => {
    const scope = scopeOfTest();
    const baseDir = options.baseDir ?? process.cwd();
    const conversion = convertRack(spec, pass, baseDir);
    const running = await starter(conversion.spec, options);
    const entry: Started = { running, checked: undefined };
    started.push(entry);
    if (conversion.given === undefined) return running;
    scope.racks++;
    const checked = new CheckedRack(
      running,
      pass,
      conversion.given,
      baseDir,
      scope.findings,
      `rack ${scope.racks}`,
    );
    entry.checked = checked;
    checked.started(conversion.given);
    return checked.handle;
  };
}
