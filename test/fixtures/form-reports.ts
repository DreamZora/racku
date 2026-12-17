/**
 * A file that `bun test` runs in the test of the order of the switch's reports, in
 * `test/forms.test.ts`: it registers the switch's hooks for the chassis pass around a stub of a
 * rack's handle, then an `afterEach` hook of its own, and journals what the stub's `stop()` and the
 * hook do, in the file that `RACKU_TEST_JOURNAL` names.
 *
 * Its first three tests fail on purpose, and its `afterAll` hook, the switch's, fails the run. It
 * isn't named `*.test.ts`, so that a run of the suites doesn't take it, and doesn't load `app.ts`,
 * so that it removes no firmware under the run that started it.
 *
 * @decision .agents/decisions/261211_024803-chassis-parity-in-ci.md#tests
 */
import { afterEach, expect, test } from "bun:test";
import { appendFileSync } from "node:fs";
import { type RackEvent, type RackHandle, type RackSpec, type SlotStatus, slot } from "racku";
import { useFormSwitch } from "./forms.ts";

const JOURNAL = process.env.RACKU_TEST_JOURNAL;

/** The test that runs, which the journal's lines name. */
let running = "";

function journal(line: string): void {
  if (JOURNAL !== undefined) appendFileSync(JOURNAL, `${line} (${running})\n`);
}

/**
 * A stub of a rack's handle, with the slots of a placed rack's spec, each in the form that the
 * spec gives it unless `wrong` says otherwise, and the events that a test emits.
 */
class StubRack {
  slots: SlotStatus[];
  readonly #listeners = new Set<(event: RackEvent) => void>();

  constructor(spec: RackSpec) {
    this.slots = Object.entries(spec.slots ?? {}).map(([u, mounted]) => ({
      name: mounted.name ?? `device${u}`,
      model: "stub",
      u: Number(u),
      height: 1,
      state: "online",
      firmware: "f1",
      source: String(mounted.source),
      inFlight: 0,
      crashes: 0,
      knownGood: "f1",
      watchdogs: [],
      stuck: [],
      listeners: [],
      ...(mounted.form === "chassis" ? { form: "chassis" as const, pid: 1000 + Number(u) } : {}),
    }));
  }

  /** Makes the slot of `name` report `sled` with `firmware`, as an instance in the wrong form. */
  wrong(name: string, firmware: string): void {
    this.slots = this.slots.map((slot) =>
      slot.name === name ? { ...slot, form: undefined, pid: undefined, firmware } : slot,
    );
  }

  /** Delivers an event to the listeners, dropping what they throw, as the rack does. */
  emit(event: RackEvent): void {
    for (const listener of this.#listeners) {
      try {
        listener(event);
      } catch {
        // The rack drops what its listeners throw.
      }
    }
  }

  get handle(): RackHandle {
    const refuse = () => Promise.reject(new Error("not in the stub"));
    return {
      status: () => this.slots.map((slot) => ({ ...slot })),
      subscribe: (listener) => {
        this.#listeners.add(listener);
        return () => this.#listeners.delete(listener);
      },
      stop: async () => {
        journal("stop");
        this.slots = [];
      },
      call: refuse,
      reload: refuse,
      restart: refuse,
      rollback: refuse,
      history: () => [],
      events: () => [],
      swap: refuse,
      plug: refuse,
      unplug: refuse,
      metrics: refuse,
      injectFault: refuse,
    };
  }
}

let stub: StubRack | undefined;
/** Makes the next stub report `sled` for its first device at its start. */
let wrongAtStart = false;
const startRack = useFormSwitch("chassis", async (spec) => {
  stub = new StubRack(spec);
  if (wrongAtStart) stub.wrong("dev", "f1");
  return stub.handle;
});

/** Makes the file's own hook throw at the end of the running test. */
let hookThrows = false;
afterEach(() => {
  journal("hook");
  if (hookThrows) {
    hookThrows = false;
    throw new Error("the file's own afterEach hook failed");
  }
});

/** A rack of one device, `dev`, in U1. */
async function oneDevice(): Promise<StubRack> {
  await startRack({ slots: { 1: slot("./dev.ts", { name: "dev" }) } }, { baseDir: "/" });
  if (stub === undefined) throw new Error("no stub");
  return stub;
}

test("a power event for a slot in another form fails the test once its racks have stopped", async () => {
  running = "event";
  const rack = await oneDevice();
  rack.wrong("dev", "f2");
  rack.emit({ type: "power", device: "dev", firmware: "f2", state: "on" });
  expect(rack.slots.length).toBe(1);
});

test("a check after the start fails the test at once", async () => {
  running = "start";
  wrongAtStart = true;
  try {
    await oneDevice();
  } finally {
    wrongAtStart = false;
  }
});

test("a finding of a test whose own hook throws fails the run from afterAll", async () => {
  running = "hook";
  const rack = await oneDevice();
  rack.wrong("dev", "f3");
  rack.emit({ type: "power", device: "dev", firmware: "f3", state: "on" });
  hookThrows = true;
});

test("the next test, whose rack runs as the switch gave it, passes", async () => {
  running = "next";
  const rack = await oneDevice();
  rack.emit({ type: "power", device: "dev", firmware: "f1", state: "on" });
  expect(rack.slots.length).toBe(1);
});
