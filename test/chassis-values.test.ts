/**
 * Tests of what crosses a process to and from a `chassis` device, through a real rack: the values
 * that can't cross, a `SharedArrayBuffer`, a `Blob`, a `File`, a file of `Bun.file()`, and a
 * `WebAssembly.Module`, in each direction, through the instance's bridge and through its host,
 * with the codes of their refusals, the buffers that a call or a result moved, the streams that a
 * refusal cancels, and the counters at both ends; values nested as deep as `postMessage` carries
 * them between two threads; the counts of events that a relay drops, with a `queueLimit` of 1 and
 * of 4; strings too long to cross, with an error's message that a refusal cuts and a crash's text
 * that the main thread cuts first; and messages whose objects and keys reach the count from which
 * the relays refuse them, or come near it, which the relays carry for seconds, while the
 * instance's watchdogs see no feed.
 *
 * The devices `test/fixtures/chassis/values.ts` and `values-client.ts` make each value that can't
 * cross in their own thread, since a call's input can't bring one to a `chassis` device.
 *
 * @decision .agents/decisions/261210_082430-chassis-form.md#values-that-cross
 * @decision .agents/decisions/261210_082430-chassis-form.md#tests
 * @decision .agents/decisions/261211_025602-chassis-details.md#values-that-cant-cross
 * @decision .agents/decisions/261211_025602-chassis-details.md#tests
 * @decision .agents/decisions/261212_081412-strings-across-a-process.md#tests
 * @decision .agents/decisions/261212_044259-log-entry-bounds.md#tests
 * @decision .agents/decisions/261215_024251-keys-across-a-process.md#tests
 */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { type RackHandle, rack, type SlotStatus, slot } from "racku";
import {
  BOXED_TOO_LONG,
  COUNT_TOO_HIGH,
  CUT_LOG_MESSAGE_MAX,
  MESSAGE_CUT,
  NAME_MAX,
  STRING_TOO_LONG,
} from "../src/chassis/wire.ts";
import { LOG_MESSAGE_MAX } from "../src/errors.ts";
import { buildFirmware } from "../src/firmware.ts";
import { Instance, type InstanceHost } from "../src/instance.ts";
import { errorOf, FIXTURES, type Recorder, tempApp, useRacks, waitFor } from "./fixtures/app.ts";
import { build, type Spec } from "./fixtures/chassis/kinds.ts";
import { freePort } from "./fixtures/net.ts";

const startRack = useRacks();

const VALUES = "./chassis/values.ts";
const CLIENT = "./chassis/values-client.ts";

/** The outcome of a call of `values-client`, as its `call` answers it. */
interface Outcome {
  ok: boolean;
  value?: Record<string, unknown>;
  code?: string;
  message?: string;
  data?: unknown;
  detached?: boolean;
  cancelled?: string | null;
}

/**
 * A rack of two pairs: `cc`, a `chassis` consumer of `sp`, a `sled` provider, and `sc`, a `sled`
 * consumer of `cp`, a `chassis` provider. What goes from the rack's side to a `chassis` device
 * crosses its bridge first, and what its device sends crosses its host first.
 */
const PAIRS = {
  slots: {
    1: slot(VALUES, { name: "sp" }),
    2: slot(VALUES, { name: "cp", form: "chassis" }),
    3: slot(CLIENT, { name: "cc", form: "chassis" }),
    4: slot(CLIENT, { name: "sc" }),
  },
  patch: [
    ["cc.values", "sp.values"],
    ["sc.values", "cp.values"],
  ] as [string, string][],
};

/** Calls `values-client`'s `call` on the device `name`. */
const viaClient = (
  running: RackHandle,
  name: string,
  input: {
    member: string;
    input?: unknown;
    spec?: Spec;
    move?: boolean;
    stream?: boolean;
    timeout?: number;
  },
) => running.call(`${name}.client`, "call", input) as Promise<Outcome>;

/** What `values-client` on `name` received of `value`. */
const receivedBy = (running: RackHandle, name: string) =>
  running.call(`${name}.client`, "received", undefined) as Promise<unknown[]>;

/** The log entries whose message matches `pattern`, as the logger got them. */
function entries(rec: Recorder, pattern: RegExp) {
  return rec.logs
    .filter((entry) => pattern.test(entry.message))
    .map(({ level, device, message, data }) => ({ level, device, message, data }));
}

/** Each slot's state and crashes, by name. */
function health(running: RackHandle): Record<string, [SlotStatus["state"], number]> {
  return Object.fromEntries(running.status().map((s) => [s.name, [s.state, s.crashes]]));
}

const SERVING: Record<string, [SlotStatus["state"], number]> = {
  sp: ["online", 0],
  cp: ["online", 0],
  cc: ["online", 0],
  sc: ["online", 0],
};

/** The values that can't cross a process that the chassis decision and its details name. */
const KINDS = [
  ["a SharedArrayBuffer", "shared"],
  ["a Blob", "blob"],
  ["a File", "file"],
  ["a file of Bun.file()", "bunfile"],
  ["a WebAssembly.Module", "wasm"],
] as const;

describe("values that can't cross a process", () => {
  // @doc docs/reference/limits.md#chassis-devices
  // @doc docs/reference/reports.md#metrics
  // @doc docs/reference/reports.md#the-log
  // @doc docs/guides/data.md#sharing-buffers
  // @doc docs/guides/data.md#what-crosses-a-process
  // @decision .agents/decisions/261210_082430-chassis-form.md#values-that-cross
  // @decision .agents/decisions/261211_025602-chassis-details.md#values-that-cant-cross
  test.each(KINDS)(
    "%s fails a call and a result, and its event doesn't arrive, through a bridge and through a host, and the counters count it where a host sees it",
    async (_label, kind) => {
      const { running, rec } = await startRack(PAIRS);
      expect(running.status().map((s) => s.form ?? "sled")).toEqual([
        "sled",
        "chassis",
        "chassis",
        "sled",
      ]);
      const spec: Spec = { kind };
      const cantCross = (where: string, what: "input" | "output") =>
        `${where}: the ${what} holds a value that can't cross a process`;

      // Through a bridge: a call to cp, from outside the rack and from sc; a result of sp to cc.
      const outside = await errorOf(running.call("cp.values", "take", build(spec)));
      expect([outside.code, outside.message]).toEqual([
        "RACK_INVALID_INPUT",
        cantCross("cp", "input"),
      ]);
      expect(await viaClient(running, "sc", { member: "take", spec })).toEqual({
        ok: false,
        code: "RACK_INVALID_INPUT",
        message: cantCross("cp.values", "input"),
      });
      expect(await viaClient(running, "cc", { member: "make", input: { spec } })).toEqual({
        ok: false,
        code: "RACK_INVALID_OUTPUT",
        message: cantCross("sp.values", "output"),
      });
      // Through a host: a call of cc to sp; a result of cp, to outside the rack and to sc.
      expect(await viaClient(running, "cc", { member: "take", spec })).toEqual({
        ok: false,
        code: "RACK_INVALID_INPUT",
        message: cantCross("sp.values", "input"),
      });
      const result = await errorOf(running.call("cp.values", "make", { spec }));
      expect([result.code, result.message]).toEqual([
        "RACK_INVALID_OUTPUT",
        cantCross("cp", "output"),
      ]);
      expect(await viaClient(running, "sc", { member: "make", input: { spec } })).toEqual({
        ok: false,
        code: "RACK_INVALID_OUTPUT",
        message: cantCross("cp.values", "output"),
      });

      // Events: sp's cross cc's bridge, and cp's its own host. Each relay warns once for its link.
      for (const provider of ["sp", "cp"]) {
        await running.call(`${provider}.values`, "emit", { spec, times: 2 });
        await running.call(`${provider}.values`, "emit", { spec: { kind: "number", n: 7 } });
      }
      const number = { type: "number", value: 7 };
      await waitFor(async () => (await receivedBy(running, "cc")).length === 1);
      await waitFor(async () => (await receivedBy(running, "sc")).length === 1);
      expect(await receivedBy(running, "cc")).toEqual([number]);
      expect(await receivedBy(running, "sc")).toEqual([number]);
      // cc's bridge warns in the rack's process, and cp's host in cp's, so their warnings reach
      // the rack's log in either order, and after or before the events that cross.
      await waitFor(() => entries(rec, /^dropped event /).length === 2);
      await Bun.sleep(100);
      const warnings = entries(rec, /^dropped event /).sort((a, b) =>
        a.message < b.message ? -1 : a.message > b.message ? 1 : 0,
      );
      expect(warnings).toEqual([
        {
          level: "warn",
          device: "cc",
          message: "dropped event value from sp: it can't cross a process",
          data: { event: "value", from: "sp" },
        },
        {
          level: "warn",
          device: "cp",
          message: "dropped event value to sc: it can't cross a process",
          data: { event: "value", to: "sc" },
        },
      ]);
      // A refusal is no malformed message, which a relay or a receiver would warn of.
      expect(entries(rec, /^dropped a /)).toEqual([]);

      // A refused call counts its code at its caller only; a refused result counts ok at its
      // provider and its code at its caller; a dropped event counts as emitted.
      const metrics = await running.metrics();
      const of = (device: string) => metrics.devices.find((entry) => entry.device === device);
      const served = (device: string) => of(device)?.provides.values;
      const called = (device: string) => of(device)?.needs.values;
      expect(metrics.outside.ports["cp.values"]).toMatchObject({
        take: { calls: 1, ok: 0, errors: { RACK_INVALID_INPUT: 1 } },
        make: { calls: 1, ok: 0, errors: { RACK_INVALID_OUTPUT: 1 } },
      });
      for (const device of ["sp", "cp"]) {
        expect(served(device)?.take).toMatchObject({ calls: 0, ok: 0 });
        const made = device === "cp" ? 2 : 1;
        expect(served(device)?.make).toMatchObject({ calls: made, ok: made, errors: {} });
        expect(served(device)?.value).toEqual({ kind: "event", emitted: 3, dropped: 0 });
      }
      for (const device of ["cc", "sc"]) {
        expect(called(device)?.take).toMatchObject({
          calls: 1,
          ok: 0,
          errors: { RACK_INVALID_INPUT: 1 },
        });
        expect(called(device)?.make).toMatchObject({
          calls: 1,
          ok: 0,
          errors: { RACK_INVALID_OUTPUT: 1 },
        });
        expect(called(device)?.value).toEqual({ kind: "event", received: 1 });
      }
      expect(health(running)).toEqual(SERVING);
    },
  );

  // The bridge answers such a call itself, which tells nothing about what the provider has taken.
  // @doc docs/guides/faults.md#overload
  // @decision .agents/decisions/261117_063228-bounded-backlogs.md#bounded-calls
  test("calls given up at a chassis provider whose event loop is blocked count toward queueLimit, also after its bridge refused one that can't cross", async () => {
    const { running } = await startRack(PAIRS, { queueLimit: 3, drainTimeout: 100 });
    const blocked = running.call("cp.values", "spin", 1_000);
    const giveUp = { member: "slow", input: 60_000, timeout: 20 };
    const refused = { member: "take", spec: { kind: "shared" } as Spec };
    const codes = [];
    for (const input of [giveUp, giveUp, refused, giveUp, giveUp]) {
      codes.push((await viaClient(running, "sc", input)).code);
    }
    expect(codes).toEqual([
      ...["RACK_TIMEOUT", "RACK_TIMEOUT", "RACK_INVALID_INPUT"],
      ...["RACK_TIMEOUT", "RACK_OVERLOADED"],
    ]);
    await blocked;
    await waitFor(async () => (await viaClient(running, "sc", { member: "slow", input: 1 })).ok);
  });
});

describe("buffers that move, and streams, beside a value that can't cross", () => {
  const SHARED: Spec = { kind: "shared" };

  // @doc docs/reference/limits.md#chassis-devices
  // @doc docs/guides/data.md#moving-buffers
  // @decision .agents/decisions/261210_082430-chassis-form.md#values-that-cross
  // @decision .agents/decisions/261116_213839-transfer-and-shared-buffers.md#transfer
  test("a call or a result that moves a buffer beside a value that can't cross is refused, and the buffer is detached at its sender all the same", async () => {
    const { running } = await startRack(PAIRS);
    // Calls: from outside the rack and from sc through cp's bridge, and from cc through its host.
    const bytes = new Uint8Array(16).fill(1);
    const outside = await errorOf(
      running.call(
        "cp.values",
        "take",
        { v: new SharedArrayBuffer(8), bytes },
        { transfer: [bytes.buffer] },
      ),
    );
    expect(outside.code).toBe("RACK_INVALID_INPUT");
    expect(bytes.buffer.detached).toBe(true);
    for (const consumer of ["sc", "cc"]) {
      expect(
        await viaClient(running, consumer, { member: "take", spec: SHARED, move: true }),
      ).toEqual(expect.objectContaining({ ok: false, code: "RACK_INVALID_INPUT", detached: true }));
    }
    // Results: of cp through its host, to outside the rack, and of sp through cc's bridge.
    const result = await errorOf(running.call("cp.values", "make", { spec: SHARED, move: true }));
    expect(result.code).toBe("RACK_INVALID_OUTPUT");
    expect(
      await viaClient(running, "cc", { member: "make", input: { spec: SHARED, move: true } }),
    ).toEqual(expect.objectContaining({ ok: false, code: "RACK_INVALID_OUTPUT" }));
    for (const provider of ["cp", "sp"]) {
      expect(await running.call(`${provider}.values`, "seen", undefined)).toEqual({
        cancelled: [],
        detached: true,
      });
    }
    // A value that crosses moves its buffer as before.
    expect(
      await viaClient(running, "sc", {
        member: "take",
        spec: { kind: "number", n: 1 },
        move: true,
      }),
    ).toEqual({ ok: true, value: { type: "Object", keys: 2 }, detached: true });
    expect(health(running)).toEqual(SERVING);
  });

  // @doc docs/reference/limits.md#chassis-devices
  // @doc docs/guides/data.md#what-crosses-a-process
  // @decision .agents/decisions/261210_082430-chassis-form.md#values-that-cross
  // @decision .agents/decisions/261118_071155-backplane-streams.md#cancellation-and-errors
  test("a call refused beside its input stream cancels the stream's source, and a result refused beside its output stream cancels it at its provider", async () => {
    const { running, rec } = await startRack(PAIRS);
    let cancelled: unknown;
    const source = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          controller.enqueue(new Uint8Array(1024));
        },
        cancel(reason) {
          cancelled = reason;
        },
      },
      { highWaterMark: 0 },
    );
    const outside = await errorOf(
      running.call("cp.values", "takeStream", { v: new SharedArrayBuffer(8), bytes: source }),
    );
    expect(outside.code).toBe("RACK_INVALID_INPUT");
    // The caller cancels the input stream of a call that failed, as for a sled provider's
    // failure, once the refusal arrives.
    await waitFor(() => cancelled !== undefined);
    expect((cancelled as { code?: unknown }).code).toBe("RACK_CANCELLED");
    // sc's call crosses cp's bridge first, and cc's its own host.
    for (const consumer of ["sc", "cc"]) {
      expect(
        await viaClient(running, consumer, { member: "takeStream", spec: SHARED, stream: true }),
      ).toEqual(
        expect.objectContaining({
          ok: false,
          code: "RACK_INVALID_INPUT",
          cancelled: "RACK_CANCELLED",
        }),
      );
    }
    // cp's result crosses its host first, and sp's cc's bridge.
    expect((await errorOf(running.call("cp.values", "makeStream", SHARED))).code).toBe(
      "RACK_INVALID_OUTPUT",
    );
    expect(await viaClient(running, "cc", { member: "makeStream", input: SHARED })).toEqual(
      expect.objectContaining({ ok: false, code: "RACK_INVALID_OUTPUT" }),
    );
    for (const provider of ["cp", "sp"]) {
      await waitFor(
        async () =>
          ((await running.call(`${provider}.values`, "seen", undefined)) as { cancelled: string[] })
            .cancelled.length === 1,
      );
      expect(await running.call(`${provider}.values`, "seen", undefined)).toEqual({
        cancelled: ["RACK_INVALID_OUTPUT"],
        detached: null,
      });
    }
    // A stream beside a value that crosses goes through.
    expect(
      await viaClient(running, "sc", {
        member: "takeStream",
        spec: { kind: "number", n: 1 },
        stream: true,
      }),
    ).toEqual(expect.objectContaining({ ok: true }));
    // The cancel that a relay posts back beside a refused call's failure finds the stream ended,
    // and drops nothing as malformed.
    expect(entries(rec, /^dropped /)).toEqual([]);
    expect(health(running)).toEqual(SERVING);
  });
});

describe("errors whose data can't cross", () => {
  // @doc docs/reference/limits.md#chassis-devices
  // @doc docs/guides/data.md#what-crosses-a-process
  // @decision .agents/decisions/261211_025602-chassis-details.md#values-that-cant-cross
  test.each([
    ["a SharedArrayBuffer", "shared"],
    ["a WebAssembly.Module", "wasm"],
  ] as const)(
    "an error whose data holds %s crosses with its code and its message, without its data, through a host and through a bridge",
    async (_label, kind) => {
      const { running } = await startRack(PAIRS);
      const failing = { data: { kind } };
      const bare = { code: "VALUES_FAILED", message: "failed on purpose" };
      // cp's failure crosses its host, to outside the rack and to sc; sp's crosses cc's bridge.
      const outside = await errorOf(running.call("cp.values", "fail", failing));
      expect([outside.code, outside.message, outside.data]).toEqual([
        bare.code,
        bare.message,
        undefined,
      ]);
      expect(await viaClient(running, "sc", { member: "fail", input: failing })).toEqual({
        ok: false,
        ...bare,
      });
      expect(await viaClient(running, "cc", { member: "fail", input: failing })).toEqual({
        ok: false,
        ...bare,
      });
      // Within the rack's process, the data stays.
      const kept = await errorOf(running.call("sp.values", "fail", failing));
      expect(kept.data).toEqual({ v: expect.anything() });
      expect(health(running)).toEqual(SERVING);
    },
  );
});

describe("requests of the rack, and replies, whose value can't cross", () => {
  // @doc docs/reference/errors.md#codes
  // @doc docs/reference/limits.md#chassis-devices
  // @doc docs/guides/data.md#what-crosses-a-process
  // @decision .agents/decisions/261210_082430-chassis-form.md#values-that-cross
  test.each(KINDS)(
    "a configuration that holds %s fails a chassis device's start with RACK_INVALID_CONFIG, and a reload that gives it one fails the device's replacement, while its instance serves on",
    async (_label, kind) => {
      const placed = (config: unknown) => ({
        slots: { 1: slot(VALUES, { name: "cp", form: "chassis", config }) },
      });
      const refused = "cp: the boot request holds a value that can't cross a process";
      const error = await errorOf(startRack(placed({ v: build({ kind }) })));
      expect([error.code, error.message]).toEqual(["RACK_INVALID_CONFIG", refused]);

      // The replacement reads what the firmware declares with the configuration first, which
      // fails as a sled device's does with a configuration that can't be cloned.
      const { running } = await startRack(placed({}));
      const pid = running.status()[0]?.pid;
      const results = await running.reload(rack("test", placed({ v: build({ kind }) })));
      const describe = ": the describe request holds a value that can't cross a process";
      expect(results.map(({ device, mode, error }) => [device, mode, error?.code])).toEqual([
        ["cp", "hot", "RACK_SWAP_REJECTED"],
      ]);
      expect(results[0]?.error?.message).toEndWith(describe);
      expect(await running.call("cp.values", "take", 1)).toEqual({ type: "number", value: 1 });
      expect(running.status()[0]).toMatchObject({
        state: "degraded",
        crashes: 0,
        pid,
        error: { code: "RACK_SWAP_REJECTED" },
      });
    },
  );

  // @doc docs/reference/errors.md#codes
  // @doc docs/reference/limits.md#chassis-devices
  // @doc docs/guides/data.md#what-crosses-a-process
  // @decision .agents/decisions/261211_025602-chassis-details.md#values-that-cant-cross
  test.each(KINDS)(
    "a snapshot that holds %s fails a hot swap of a chassis device with RACK_HOOK_FAILED, and its instance serves on",
    async (_label, kind) => {
      const { running } = await startRack({
        slots: {
          1: slot(VALUES, { name: "sp", config: { snapshot: { kind } } }),
          2: slot(VALUES, { name: "cp", form: "chassis", config: { snapshot: { kind } } }),
        },
      });
      const pid = running.status()[1]?.pid;
      const error = await errorOf(running.swap("cp"));
      const refused = "snapshot returned a value that can't cross a process";
      expect([error.code, error.message]).toEqual(["RACK_HOOK_FAILED", refused]);
      expect(await running.call("cp.values", "take", 1)).toEqual({ type: "number", value: 1 });
      // A swap that failed leaves its device degraded, serving on, as on sled.
      expect(running.status()[1]).toMatchObject({
        state: "degraded",
        crashes: 0,
        pid,
        error: { code: "RACK_HOOK_FAILED", message: refused },
      });
      // Within the rack's process, the snapshot hands its value over.
      await running.swap("sp");
    },
  );

  // A rack sends a chassis instance a restore whose state holds such a value only after a change
  // of form, from a sled instance's snapshot; the test sends it through the instance itself.
  // @doc docs/guides/data.md#what-crosses-a-process
  // @decision .agents/decisions/261210_082430-chassis-form.md#values-that-cross
  test.each([...KINDS, ["a value nested as deep as postMessage carries it", "deep"]] as const)(
    "a restore whose state holds %s fails at the bridge with RACK_INVALID_CONFIG, which the hook's failure names, and the instance answers on",
    async (_label, kind) => {
      const firmware = await buildFirmware(join(FIXTURES, "chassis", "values.ts"), FIXTURES);
      const host: InstanceHost = {
        onData: () => {},
        onLog: () => {},
        onExit: () => {},
        onBite: () => {},
        onAsk: () => Promise.resolve({ guarded: false }),
      };
      const instance = new Instance(firmware, "values", host, "chassis");
      try {
        await instance.boot({
          name: "values",
          u: 1,
          config: undefined,
          baseDir: FIXTURES,
          callTimeout: 5_000,
          watchdog: 0,
          queueLimit: 100,
          logLimit: 1_000,
          timeout: 10_000,
        });
        await instance.hook("powerOn", 10_000, { listeners: [] });
        const spec: Spec = kind === "deep" ? { kind, n: deepest() } : { kind };
        const error = await errorOf(instance.hook("restore", 10_000, { state: build(spec) }));
        const refused = "values: the restore request holds a value that can't cross a process";
        expect([error.code, error.message, error.data]).toEqual([
          "RACK_HOOK_FAILED",
          `values: restore failed: ${refused}`,
          { hook: "restore", cause: { code: "RACK_INVALID_CONFIG", message: refused } },
        ]);
        expect(await instance.metrics(5_000)).toMatchObject({ provides: { values: {} } });
        expect(instance.dead).toBe(false);
      } finally {
        await instance.end(5_000);
      }
    },
  );
});

/**
 * The most objects that a chain nested in a field of a message can hold for the message to cross
 * between two threads, as `postMessage` carries it: 40,000 with Bun 1.4.4, which with the
 * message's own level make the 40,001 levels that Bun's serializer carries. A relay's envelope
 * adds a level around the message, so Bun's IPC refuses it.
 */
function deepest(): number {
  const carries = (n: number) => {
    try {
      structuredClone({ m: build({ kind: "deep", n }) });
      return true;
    } catch (error) {
      if (error instanceof RangeError) return false;
      throw error;
    }
  };
  let depth = 40_000;
  while (!carries(depth)) depth--;
  while (carries(depth + 1)) depth++;
  return depth;
}

describe("values nested as deep as postMessage carries them between two threads", () => {
  // @doc docs/reference/limits.md#chassis-devices
  // @doc docs/guides/data.md#what-crosses-a-process
  // @decision .agents/decisions/261211_025602-chassis-details.md#values-that-cant-cross
  test("a call, a result, and an event so deep get the outcomes of a value that can't cross, through a bridge and through a host, and the relays and their channels serve on", async () => {
    const { running, rec } = await startRack(PAIRS);
    const n = deepest();
    const deep: Spec = { kind: "deep", n };
    // Between two threads, the value crosses.
    expect(await running.call("sp.values", "take", build(deep))).toEqual({
      type: "Object",
      depth: n,
    });
    // Through a bridge: calls to cp, and sp's result and event to cc.
    expect((await errorOf(running.call("cp.values", "take", build(deep)))).code).toBe(
      "RACK_INVALID_INPUT",
    );
    expect(await viaClient(running, "sc", { member: "take", spec: deep })).toMatchObject({
      ok: false,
      code: "RACK_INVALID_INPUT",
    });
    expect(await viaClient(running, "cc", { member: "make", input: { spec: deep } })).toMatchObject(
      {
        ok: false,
        code: "RACK_INVALID_OUTPUT",
      },
    );
    // Through a host: cc's call to sp, and cp's results and event.
    expect(await viaClient(running, "cc", { member: "take", spec: deep })).toMatchObject({
      ok: false,
      code: "RACK_INVALID_INPUT",
    });
    expect((await errorOf(running.call("cp.values", "make", { spec: deep }))).code).toBe(
      "RACK_INVALID_OUTPUT",
    );
    expect(await viaClient(running, "sc", { member: "make", input: { spec: deep } })).toMatchObject(
      {
        ok: false,
        code: "RACK_INVALID_OUTPUT",
      },
    );
    for (const provider of ["sp", "cp"]) {
      await running.call(`${provider}.values`, "emit", { spec: deep });
      await running.call(`${provider}.values`, "emit", { spec: { kind: "number", n: 7 } });
    }
    for (const consumer of ["cc", "sc"]) {
      await waitFor(async () => (await receivedBy(running, consumer)).length === 1);
      expect(await receivedBy(running, consumer)).toEqual([{ type: "number", value: 7 }]);
    }
    // Two relays drop the two events, cc's bridge in the rack's process and cp's host in cp's, and
    // their warnings reach the rack's log in either order, and after or before the events that
    // cross.
    await waitFor(() => entries(rec, /^dropped event /).length === 2);
    await Bun.sleep(100);
    expect(
      entries(rec, /^dropped event /)
        .map((entry) => entry.message)
        .sort(),
    ).toEqual([
      "dropped event value from sp: it can't cross a process",
      "dropped event value to sc: it can't cross a process",
    ]);
    // The relays and their channels carry what comes next, each way.
    expect(await running.call("cp.values", "take", build({ kind: "deep", n: 100 }))).toEqual({
      type: "Object",
      depth: 100,
    });
    for (const consumer of ["cc", "sc"]) {
      expect(await viaClient(running, consumer, { member: "make", input: { spec: deep } })).toEqual(
        expect.objectContaining({ ok: false }),
      );
      expect(
        await viaClient(running, consumer, { member: "take", spec: { kind: "number", n: 2 } }),
      ).toEqual({ ok: true, value: { type: "number", value: 2 } });
    }
    expect(health(running)).toEqual(SERVING);
  });

  // @doc docs/guides/data.md#what-crosses-a-process
  // @decision .agents/decisions/261211_025602-chassis-details.md#values-that-cant-cross
  test("a configuration so deep fails a chassis device's start with RACK_INVALID_CONFIG, and a snapshot so deep fails its hot swap with RACK_HOOK_FAILED", async () => {
    const n = deepest();
    const error = await errorOf(
      startRack({
        slots: {
          1: slot(VALUES, { name: "cp", form: "chassis", config: build({ kind: "deep", n }) }),
        },
      }),
    );
    expect([error.code, error.message]).toEqual([
      "RACK_INVALID_CONFIG",
      "cp: the boot request holds a value that can't cross a process",
    ]);
    const { running } = await startRack({
      slots: {
        1: slot(VALUES, { name: "cp", form: "chassis", config: { snapshot: { kind: "deep", n } } }),
      },
    });
    const swap = await errorOf(running.swap("cp"));
    expect([swap.code, swap.message]).toEqual([
      "RACK_HOOK_FAILED",
      "snapshot returned a value that can't cross a process",
    ]);
    expect(await running.call("cp.values", "take", 1)).toEqual({ type: "number", value: 1 });
    expect(running.status()[0]).toMatchObject({ state: "degraded", crashes: 0 });
  });
});

describe("events that a relay drops, and the provider's bound of events", () => {
  /** Waits for the warning of the relay that dropped an event, and for its taken to arrive. */
  async function dropped(rec: Recorder, count: number): Promise<void> {
    await waitFor(() => entries(rec, /^dropped event /).length === count);
    await Bun.sleep(100);
  }

  // @doc docs/reference/limits.md#chassis-devices
  // @doc docs/guides/data.md#what-crosses-a-process
  // @decision .agents/decisions/261211_025602-chassis-details.md#values-that-cant-cross
  test("with a queueLimit of 1, an event that can't cross and then one that can: the second arrives, through a host and through a bridge", async () => {
    const { running, rec } = await startRack(PAIRS, { queueLimit: 1 });
    await running.call("cp.values", "emit", { spec: { kind: "shared" } });
    await running.call("sp.values", "emit", { spec: { kind: "shared" } });
    await dropped(rec, 2);
    await running.call("cp.values", "emit", { spec: { kind: "number", n: 1 } });
    await running.call("sp.values", "emit", { spec: { kind: "number", n: 1 } });
    for (const consumer of ["sc", "cc"]) {
      await waitFor(async () => (await receivedBy(running, consumer)).length === 1);
      expect(await receivedBy(running, consumer)).toEqual([{ type: "number", value: 1 }]);
    }
    const metrics = await running.metrics();
    for (const device of ["sp", "cp"]) {
      const port = metrics.devices.find((entry) => entry.device === device)?.provides.values;
      expect(port?.value).toEqual({ kind: "event", emitted: 2, dropped: 0 });
    }
  });

  // With chassis devices at both ends of a link, the provider's host drops an event that can't
  // cross and reports it as taken, and the consumer's bridge passes on the counts of the events
  // that it sends, so that their corrections add up: the provider counts both events taken, and
  // with a queueLimit of 1 sends the next.
  // @doc docs/reference/limits.md#chassis-devices
  // @decision .agents/decisions/261211_025602-chassis-details.md#values-that-cant-cross
  test("with a queueLimit of 1 on a link between two chassis devices, an event that can't cross, then one that can, and then another: each that can arrives", async () => {
    const { running, rec } = await startRack(
      {
        slots: {
          1: slot(VALUES, { name: "cp", form: "chassis" }),
          2: slot(CLIENT, { name: "cc", form: "chassis" }),
        },
      },
      { queueLimit: 1 },
    );
    await running.call("cp.values", "emit", { spec: { kind: "shared" } });
    await dropped(rec, 1);
    await running.call("cp.values", "emit", { spec: { kind: "number", n: 1 } });
    await waitFor(async () => (await receivedBy(running, "cc")).length === 1);
    // The consumer's taken of the event that arrived goes back through four relays.
    await Bun.sleep(300);
    await running.call("cp.values", "emit", { spec: { kind: "number", n: 2 } });
    await waitFor(async () => (await receivedBy(running, "cc")).length === 2);
    expect(await receivedBy(running, "cc")).toEqual([
      { type: "number", value: 1 },
      { type: "number", value: 2 },
    ]);
    expect(entries(rec, /^dropped /)).toEqual([
      {
        level: "warn",
        device: "cp",
        message: "dropped event value to cc: it can't cross a process",
        data: { event: "value", to: "cc" },
      },
    ]);
    const metrics = await running.metrics();
    const port = metrics.devices.find((entry) => entry.device === "cp")?.provides.values;
    expect(port?.value).toEqual({ kind: "event", emitted: 3, dropped: 0 });
  });

  // @decision .agents/decisions/261211_025602-chassis-details.md#values-that-cant-cross
  test.each([
    ["a host", "cp", "sc"],
    ["a bridge", "sp", "cc"],
  ])(
    "with a queueLimit of 4, once %s dropped events, a provider whose consumer's Worker is kept busy sends it at most 4 more, and counts the rest as dropped",
    async (_relay, provider, consumer) => {
      const { running, rec } = await startRack(PAIRS, { queueLimit: 4 });
      // As many as the bound lets the provider send before the relay's takens come back.
      await running.call(`${provider}.values`, "emit", { spec: { kind: "shared" }, times: 4 });
      await dropped(rec, 1);
      const spinning = running.call(`${consumer}.client`, "spin", 1_500);
      await Bun.sleep(200);
      await running.call(`${provider}.values`, "emit", {
        spec: { kind: "number", n: 1 },
        times: 10,
      });
      await spinning;
      await waitFor(async () => (await receivedBy(running, consumer)).length === 4);
      await Bun.sleep(200);
      expect(await receivedBy(running, consumer)).toEqual(
        Array.from({ length: 4 }, () => ({ type: "number", value: 1 })),
      );
      const metrics = await running.metrics();
      const port = metrics.devices.find((entry) => entry.device === provider)?.provides.values;
      expect(port?.value).toEqual({ kind: "event", emitted: 14, dropped: 6 });
      // The consumer caught up, so the provider's next event goes out.
      await running.call(`${provider}.values`, "emit", { spec: { kind: "number", n: 2 } });
      await waitFor(async () => (await receivedBy(running, consumer)).length === 5);
    },
  );
});

describe("strings too long to cross a process", () => {
  const cantCross = (where: string, what: "input" | "output") =>
    `${where}: the ${what} holds a value that can't cross a process`;

  // Strings of 2^28 one-byte characters, which the walk refuses before send(), so that no test
  // serializes one.
  // @doc docs/reference/limits.md#chassis-devices
  // @doc docs/guides/data.md#what-crosses-a-process
  // @decision .agents/decisions/261212_081412-strings-across-a-process.md#outcomes-by-kind
  test("a string of 2^28 characters fails a call to a chassis device and a result of it by their kinds, its event doesn't arrive, and the device serves on", async () => {
    const { running, rec } = await startRack(PAIRS);
    const long = "x".repeat(STRING_TOO_LONG);
    const spec: Spec = { kind: "string", n: STRING_TOO_LONG };
    // A call through cp's bridge, from outside the rack and from sc.
    const outside = await errorOf(running.call("cp.values", "take", long));
    expect([outside.code, outside.message]).toEqual([
      "RACK_INVALID_INPUT",
      cantCross("cp", "input"),
    ]);
    expect(await viaClient(running, "sc", { member: "take", spec })).toEqual({
      ok: false,
      code: "RACK_INVALID_INPUT",
      message: cantCross("cp.values", "input"),
    });
    // A result through cp's host, to sc.
    expect(await viaClient(running, "sc", { member: "make", input: { spec } })).toEqual({
      ok: false,
      code: "RACK_INVALID_OUTPUT",
      message: cantCross("cp.values", "output"),
    });
    // An event through cp's host, warned of once for the link.
    await running.call("cp.values", "emit", { spec, times: 2 });
    await running.call("cp.values", "emit", { spec: { kind: "number", n: 3 } });
    await waitFor(async () => (await receivedBy(running, "sc")).length === 1);
    expect(await receivedBy(running, "sc")).toEqual([{ type: "number", value: 3 }]);
    expect(entries(rec, /^dropped event /)).toEqual([
      {
        level: "warn",
        device: "cp",
        message: "dropped event value to sc: it can't cross a process",
        data: { event: "value", to: "sc" },
      },
    ]);
    const metrics = await running.metrics();
    const cp = metrics.devices.find((entry) => entry.device === "cp")?.provides.values;
    expect(cp?.make).toMatchObject({ calls: 1, ok: 1, errors: {} });
    expect(cp?.take).toMatchObject({ calls: 0 });
    expect(cp?.value).toEqual({ kind: "event", emitted: 3, dropped: 0 });
    expect(await running.call("cp.values", "take", "xy")).toEqual({
      type: "string",
      length: 2,
      start: "xy",
      end: "xy",
    });
    expect(health(running)).toEqual(SERVING);
  }, 30_000);

  // @doc docs/reference/limits.md#chassis-devices
  // @doc docs/guides/data.md#what-crosses-a-process
  // @decision .agents/decisions/261212_081412-strings-across-a-process.md#outcomes-by-kind
  test("a configuration that holds a string of 2^28 characters fails a chassis device's start with RACK_INVALID_CONFIG, and a snapshot that does fails its hot swap with RACK_HOOK_FAILED", async () => {
    const error = await errorOf(
      startRack({
        slots: {
          1: slot(VALUES, {
            name: "cp",
            form: "chassis",
            config: { s: "x".repeat(STRING_TOO_LONG) },
          }),
        },
      }),
    );
    expect([error.code, error.message]).toEqual([
      "RACK_INVALID_CONFIG",
      "cp: the boot request holds a value that can't cross a process",
    ]);
    const spec: Spec = { kind: "string", n: STRING_TOO_LONG };
    const { running } = await startRack({
      slots: { 1: slot(VALUES, { name: "cp", form: "chassis", config: { snapshot: spec } }) },
    });
    const swap = await errorOf(running.swap("cp"));
    expect([swap.code, swap.message]).toEqual([
      "RACK_HOOK_FAILED",
      "snapshot returned a value that can't cross a process",
    ]);
    expect(await running.call("cp.values", "take", 1)).toEqual({ type: "number", value: 1 });
    expect(running.status()[0]).toMatchObject({ state: "degraded", crashes: 0 });
  }, 30_000);

  // @doc docs/reference/limits.md#chassis-devices
  // @doc docs/guides/data.md#what-crosses-a-process
  // @decision .agents/decisions/261212_081412-strings-across-a-process.md#boxed-strings
  test("boxed strings of 2^16 characters in all fail a call to a chassis device with RACK_INVALID_INPUT, and of one fewer arrive", async () => {
    const { running } = await startRack(PAIRS);
    const boxed = (n: number) => new String("x".repeat(n));
    const refused = await errorOf(running.call("cp.values", "take", boxed(BOXED_TOO_LONG)));
    expect(refused.code).toBe("RACK_INVALID_INPUT");
    expect(await running.call("cp.values", "take", boxed(BOXED_TOO_LONG - 1))).toEqual({
      type: "String",
      length: BOXED_TOO_LONG - 1,
    });
    expect(
      await viaClient(running, "cc", {
        member: "take",
        spec: { kind: "boxed", n: BOXED_TOO_LONG },
      }),
    ).toEqual({ ok: false, code: "RACK_INVALID_INPUT", message: cantCross("sp.values", "input") });
    expect(health(running)).toEqual(SERVING);
  });

  // @doc docs/reference/limits.md#chassis-devices
  // @doc docs/guides/data.md#what-crosses-a-process
  // @decision .agents/decisions/261212_081412-strings-across-a-process.md#an-error-whose-message-cant-cross
  test("an error whose message has 2^28 characters crosses with its code and its message cut, and one whose code has 2^28 characters fails its caller with RACK_INVALID_OUTPUT, through a host and through a bridge", async () => {
    const { running } = await startRack(PAIRS);
    const cut = `${"m".repeat(CUT_LOG_MESSAGE_MAX - MESSAGE_CUT.length - 1)}…${MESSAGE_CUT}`;
    expect(cut).toHaveLength(CUT_LOG_MESSAGE_MAX);
    const longMessage = { messageLength: STRING_TOO_LONG };
    const longCode = { codeLength: STRING_TOO_LONG };
    // cp's failures cross its host, to outside the rack; sp's cross cc's bridge.
    const message = await errorOf(running.call("cp.values", "fail", longMessage));
    expect([message.code, message.message, message.data]).toEqual([
      "VALUES_FAILED",
      cut,
      undefined,
    ]);
    expect(await viaClient(running, "cc", { member: "fail", input: longMessage })).toEqual({
      ok: false,
      code: "VALUES_FAILED",
      message: cut,
    });
    const code = await errorOf(running.call("cp.values", "fail", longCode));
    expect([code.code, code.message]).toEqual(["RACK_INVALID_OUTPUT", cantCross("cp", "output")]);
    expect(await viaClient(running, "cc", { member: "fail", input: longCode })).toEqual({
      ok: false,
      code: "RACK_INVALID_OUTPUT",
      message: cantCross("sp.values", "output"),
    });
    expect(health(running)).toEqual(SERVING);
  }, 30_000);

  // The host drops the ask to reserve the port, which no answer can refuse, so the hook waits
  // until its timeout. With port 0, the Worker host binds before it asks, which fails at once.
  // @doc docs/reference/limits.md#chassis-devices
  // @decision .agents/decisions/261212_081412-strings-across-a-process.md#outcomes-by-kind
  test("a listener on a declared port whose hostname has 2^28 characters gets no answer from the rack, so the powerOn of a chassis device that opens it fails at hookTimeout with RACK_HOOK_FAILED", async () => {
    const app = await tempApp();
    try {
      await app.write(
        "devices/long-host.ts",
        `import { device } from "racku";

export default device({
  model: "long-host",
  async powerOn(ctx) {
    const hostname = "h".repeat(${STRING_TOO_LONG});
    await ctx.serve({ hostname, port: ${await freePort()}, fetch: () => new Response() });
    return {};
  },
});
`,
      );
      const error = await errorOf(
        startRack(
          { slots: { 1: slot("./devices/long-host.ts", { form: "chassis" }) } },
          { baseDir: app.dir, hookTimeout: 5_000 },
        ),
      );
      expect([error.code, error.message]).toEqual([
        "RACK_HOOK_FAILED",
        "long-host: powerOn timed out after 5000 ms",
      ]);
    } finally {
      await app.remove();
    }
  }, 60_000);

  // @doc docs/reference/reports.md#the-log
  // @decision .agents/decisions/261212_081412-strings-across-a-process.md#log-notices-and-the-relays-own-entries
  test("an event whose name has 2^28 characters, which a sled provider posts on its end of a link to a chassis consumer, is dropped by the consumer's bridge, which warns once with the name cut to 1,024 characters", async () => {
    const { running, rec } = await startRack({
      slots: {
        1: slot("./devices/taker.ts", { name: "low" }),
        2: slot("./devices/taker.ts", { name: "high", form: "chassis", config: { need: true } }),
      },
    });
    expect(await running.call("high.taker", "peer", "before")).toBe("before");
    const event = { t: "event", event: "e".repeat(STRING_TOO_LONG), payload: null };
    await running.call("low.taker", "post", { on: "link", messages: [event, event] });
    await waitFor(() => entries(rec, /^dropped event /).length === 1);
    const name = `${"e".repeat(NAME_MAX - 1)}…`;
    expect(await running.call("high.taker", "peer", "after")).toBe("after");
    await Bun.sleep(50);
    expect(entries(rec, /^dropped event /)).toEqual([
      {
        level: "warn",
        device: "high",
        message: `dropped event ${name} from low: it can't cross a process`,
        data: { event: name, from: "low" },
      },
    ]);
    expect(running.status().map((s) => [s.name, s.state, s.crashes])).toEqual([
      ["low", "online", 0],
      ["high", "online", 0],
    ]);
  }, 30_000);

  // The main thread cuts a crash's text to the bound of a log entry's message where it receives
  // it, so the down request of a chassis consumer's link crosses whole.
  // @decision .agents/decisions/261212_044259-log-entry-bounds.md#the-chassis-form
  // @decision .agents/decisions/261212_081412-strings-across-a-process.md#an-error-whose-message-cant-cross
  test("a sled provider that crashes with an uncaught error of 2^28 characters fails its chassis consumer's calls in flight with RACK_DEVICE_FAULT and the message that the main thread cut to 16,384 characters, as a sled consumer's", async () => {
    const { running } = await startRack({
      slots: {
        1: slot(VALUES, { name: "sp" }),
        2: slot(CLIENT, { name: "cc", form: "chassis" }),
        3: slot(CLIENT, { name: "sc" }),
      },
    });
    const inFlight = ["cc", "sc"].map((consumer) =>
      viaClient(running, consumer, { member: "slow", input: 60_000 }),
    );
    await waitFor(() => running.status()[0]?.inFlight === 2);
    await running.call("sp.values", "throwLong", STRING_TOO_LONG);
    const [chassis, sled] = await Promise.all(inFlight);
    // Small facts of the long messages, so that a failure doesn't print them.
    const message = chassis?.message ?? "";
    expect([chassis?.ok, chassis?.code]).toEqual([false, "RACK_DEVICE_FAULT"]);
    expect([sled?.ok, sled?.code]).toEqual([false, "RACK_DEVICE_FAULT"]);
    expect(message === sled?.message).toBe(true);
    const prefix = /^sp: instance exited with code \d+: /.exec(message)?.[0] ?? "";
    expect(prefix).not.toBe("");
    expect([message.length - prefix.length, message.at(-1)]).toEqual([LOG_MESSAGE_MAX, "…"]);
    await waitFor(
      () => running.status()[0]?.state === "online" && running.status()[0]?.crashes === 1,
      10_000,
    );
    expect(await viaClient(running, "cc", { member: "take", input: 1 })).toEqual({
      ok: true,
      value: { type: "number", value: 1 },
    });
  }, 30_000);
});

describe("messages whose objects and keys reach the count from which the relays refuse them", () => {
  // A call from outside the rack counts 9 beside its input: the message, and its keys t, id,
  // port, member, input, deadline, idle, and caller. A result counts 5 beside its value: the
  // message, and its keys t, id, ok, and value. An array counts 1, and its length.
  const CALL = 9;
  const RESULT = 5;
  const array = (count: number, beside: number): Spec => ({
    kind: "array",
    n: count - beside - 1,
  });

  // @doc docs/reference/limits.md#chassis-devices
  // @doc docs/guides/data.md#what-crosses-a-process
  // @decision .agents/decisions/261215_024251-keys-across-a-process.md#outcomes-by-kind
  test("an array that brings a call's count to the bound fails it with RACK_INVALID_INPUT, one that brings a result's fails it with RACK_INVALID_OUTPUT and counts ok at its provider, and a map of 2^20 numbers to numbers crosses", async () => {
    const { running } = await startRack({
      slots: { 1: slot(VALUES, { name: "cp", form: "chassis" }) },
    });
    const input = await errorOf(
      running.call("cp.values", "take", build(array(COUNT_TOO_HIGH, CALL))),
    );
    expect([input.code, input.message]).toEqual([
      "RACK_INVALID_INPUT",
      "cp: the input holds a value that can't cross a process",
    ]);
    const output = await errorOf(
      running.call("cp.values", "make", { spec: array(COUNT_TOO_HIGH, RESULT) }),
    );
    expect([output.code, output.message]).toEqual([
      "RACK_INVALID_OUTPUT",
      "cp: the output holds a value that can't cross a process",
    ]);
    // A map's entries count only as the objects among them.
    const size = 2 ** 20;
    expect(await running.call("cp.values", "take", build({ kind: "map", n: size }))).toEqual({
      type: "Map",
      size,
    });
    const metrics = await running.metrics();
    expect(metrics.devices[0]?.provides.values?.make).toMatchObject({
      calls: 1,
      ok: 1,
      errors: {},
    });
    expect(metrics.outside.ports["cp.values"]).toMatchObject({
      take: { calls: 2, ok: 1, errors: { RACK_INVALID_INPUT: 1 } },
      make: { calls: 1, ok: 0, errors: { RACK_INVALID_OUTPUT: 1 } },
    });
    expect(running.status()[0]).toMatchObject({ state: "online", crashes: 0 });
  }, 60_000);

  /**
   * Calls the sled device `sp` every 50 ms, from before `start` starts its work until the work
   * settles, and gives the work's outcome, and the longest time in which `sp` answered nothing
   * while the work ran: between two answers, or between the start or the end of the work and the
   * answer next to it.
   */
  async function throughout<T>(running: RackHandle, start: () => Promise<T>) {
    const times: number[] = [];
    let settled = false;
    const polling = (async () => {
      while (!settled) {
        await running.call("sp.values", "take", times.length);
        times.push(performance.now());
        await Bun.sleep(50);
      }
    })();
    await waitFor(() => times.length > 0);
    const begun = performance.now();
    const outcome = await start().then(
      (value) => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error }),
    );
    const end = performance.now();
    settled = true;
    await polling;
    const within = [begun, ...times.filter((time) => time > begun && time < end), end];
    const gaps = within.slice(1).map((time, index) => time - (within[index] as number));
    return { outcome, silent: Math.max(...gaps) };
  }

  // The array makes the bite show the relays' hold alone: a device's own post of such an array
  // holds its event loop about 0.1 s, as the decision measured.
  // @doc docs/guides/faults.md#hangs-and-watchdogs
  // @doc docs/reference/errors.md#codes
  // @doc docs/reference/limits.md#chassis-devices
  // @doc docs/guides/data.md#what-crosses-a-process
  // @decision .agents/decisions/261215_024251-keys-across-a-process.md#a-crossing-and-the-watchdog
  test("with a watchdog of 1,000 ms, a call to a chassis device whose input, and one whose result, brings the count to 2^22 - 1 makes its event-loop watchdog bite while the relays carry it, and the device resets, while a sled device answers throughout and takes the same calls without a bite", async () => {
    const { running, rec } = await startRack(
      {
        slots: {
          1: slot(VALUES, { name: "sp" }),
          2: slot(VALUES, { name: "cp", form: "chassis" }),
        },
      },
      { watchdog: 1_000 },
    );
    const bite = 'cp: watchdog "event loop" was not fed for 1000 ms';
    const near = COUNT_TOO_HIGH - 1;
    const input = build(array(near, CALL));
    const calls = [
      () => running.call("cp.values", "take", input),
      () => running.call("cp.values", "make", { spec: array(near, RESULT) }),
    ];
    for (const [index, call] of calls.entries()) {
      const { outcome, silent } = await throughout(running, call);
      expect(outcome.ok).toBe(false);
      const error = (outcome as { error: { code?: string; message?: string } }).error;
      expect([error.code, error.message]).toEqual(["RACK_DEVICE_FAULT", bite]);
      // On the workstation, the sled device was silent at most 80 ms while such a call ran, the
      // main thread's copy of the input included, as the bridge's Worker and the child carried
      // the message; a silence of half the watchdog's timeout would mean that the crossing held
      // the rack's main thread, or the sled device, too.
      expect(silent).toBeLessThan(500);
      await waitFor(
        () => running.status()[1]?.state === "online" && running.status()[1]?.crashes === index + 1,
        30_000,
      );
      expect(await running.call("cp.values", "take", 1)).toEqual({ type: "number", value: 1 });
    }
    expect(
      rec.events.flatMap((event) =>
        event.type === "fault" ? [[event.device, event.reset, event.error.data]] : [],
      ),
    ).toEqual([
      ["cp", true, { watchdog: "event loop", timeout: 1_000 }],
      ["cp", true, { watchdog: "event loop", timeout: 1_000 }],
    ]);
    // Within the rack's process, the same calls answer, and the sled device's watchdog doesn't
    // bite.
    expect(await running.call("sp.values", "take", build(array(near, CALL)))).toEqual({
      type: "Array",
      length: near - CALL - 1,
      last: near - CALL - 2,
    });
    const made = (await running.call("sp.values", "make", {
      spec: array(near, RESULT),
    })) as number[];
    expect(made.length).toBe(near - RESULT - 1);
    expect(running.status()[0]).toMatchObject({ state: "online", crashes: 0 });
  }, 120_000);

  // On the workstation, the bridge's receipt and count of such an object held the instance's
  // counters about 4 s, as the decision measured.
  // @doc docs/reference/limits.md#chassis-devices
  // @doc docs/guides/data.md#what-crosses-a-process
  // @decision .agents/decisions/261215_024251-keys-across-a-process.md#a-crossing-and-the-watchdog
  test("with a watchdog of 1,000 ms, a call to a chassis device whose input is an object of keys 100000 + 2i that brings the count to 2^22 makes its event-loop watchdog bite before the refusal, and the device resets and answers the next call", async () => {
    const { running } = await startRack(
      { slots: { 1: slot(VALUES, { name: "cp", form: "chassis" }) } },
      { watchdog: 1_000 },
    );
    // The object counts 1, and its keys.
    const keys = build({ kind: "keys", n: COUNT_TOO_HIGH - CALL - 1 });
    const error = await errorOf(running.call("cp.values", "take", keys));
    expect([error.code, error.message]).toEqual([
      "RACK_DEVICE_FAULT",
      'cp: watchdog "event loop" was not fed for 1000 ms',
    ]);
    await waitFor(
      () => running.status()[0]?.state === "online" && running.status()[0]?.crashes === 1,
      60_000,
    );
    expect(await running.call("cp.values", "take", 1)).toEqual({ type: "number", value: 1 });
  }, 120_000);
});
