/**
 * Tests of the test bench, `racku/bench`: one device in a rack of its own, with stubs for its
 * needs that the tests implement.
 *
 * @decision .agents/decisions/261118_173457-device-test-bench.md#tests
 */
import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type LogEntry, RackError, type RackHandle, rack, type SlotStatus } from "racku";
import { bench, stub } from "racku/bench";
import { Kv } from "racku/std";
import { resetSeams, setSeams } from "../src/chassis/entries.ts";
import { codeOf, errorOf, FIXTURES, useTimerWarnings, WINDOWS, waitFor } from "./fixtures/app.ts";
import { Blobs } from "./fixtures/connectors.ts";
import { processState } from "./fixtures/processes.ts";

const timerWarnings = useTimerWarnings();

const ORDERS = "./devices/orders.ts";
const BENCHES = join(FIXTURES, ".rack", "bench");
const MiB = 1024 * 1024;

/** A key-value stub over a map. */
function memoryKv() {
  const store = new Map<string, string>();
  const kv = stub(Kv, {
    get: (key) => store.get(key) ?? null,
    set: ({ key, value }) => {
      store.set(key, value);
    },
  });
  return { store, kv };
}

/** A blob-store stub over a map, whose `put` reads the stream it gets. */
function memoryBlobs() {
  const files = new Map<string, Uint8Array>();
  const blobs = stub(Blobs, {
    async put({ name, bytes }) {
      const data = await Bun.readableStreamToBytes(bytes);
      files.set(name, data);
      return data.byteLength;
    },
    get(name) {
      const data = files.get(name) ?? new Uint8Array();
      return { size: data.byteLength, bytes: new Blob([data]).stream() };
    },
  });
  return { files, blobs };
}

function bytesStream(size: number): ReadableStream<Uint8Array> {
  return new Blob([new Uint8Array(size).fill(7)]).stream();
}

describe("the bench", () => {
  // @doc docs/guides/testing.md#the-bench
  // @doc docs/guides/testing.md#stubs
  test("a device runs against stubs, which validate and record its calls and emit to it", async () => {
    const { store, kv } = memoryKv();
    const { blobs } = memoryBlobs();
    await using orders = await bench(ORDERS, {
      baseDir: FIXTURES,
      config: { currency: "EUR" },
      needs: { kv, blobs },
    });
    const order = await orders.call<{ id: string }>("orders", "create", {
      item: "tea",
      quantity: 2,
    });
    expect(order).toEqual({ id: "1" });
    expect(JSON.parse(store.get("order:1") ?? "null")).toEqual({
      item: "tea",
      quantity: 2,
      currency: "EUR",
    });
    expect(orders.needs.kv.calls).toEqual([
      {
        member: "set",
        input: { key: "order:1", value: expect.any(String) },
        at: expect.any(Number),
      },
    ]);
    expect(await orders.call("orders", "find", "1")).toBe(store.get("order:1") as string);

    await kv.emit.changed({ key: "order:1" });
    await waitFor(
      async () => (await orders.call<string[]>("orders", "seen", undefined)).length > 0,
    );
    expect(await orders.call("orders", "seen", undefined)).toEqual(["order:1"]);
    expect(await codeOf(kv.emit.changed({ key: 1 } as never))).toBe("RACK_INVALID_OUTPUT");

    // The event from powerOn came before anything subscribed, so it reached no one.
    await waitFor(() => orders.events.length > 0);
    expect(orders.events).toEqual([
      { port: "orders", event: "created", payload: { id: "1" }, at: expect.any(Number) },
    ]);
    expect(orders.rack.status().map((slot) => slot.name)).toEqual([
      "stub-kv",
      "stub-blobs",
      "orders",
      "probe",
    ]);
    // A stub serves one running bench at a time.
    expect(
      await codeOf(
        bench(ORDERS, {
          baseDir: FIXTURES,
          name: "second",
          config: { currency: "EUR" },
          needs: { kv, blobs: memoryBlobs().blobs },
        }),
      ),
    ).toBe("RACK_MANIFEST");
  });

  // @doc docs/guides/testing.md#members-of-a-bench
  // @doc docs/reference/limits.md#the-bench
  test("records keep the last 10 000 entries, and count the older ones they dropped", async () => {
    const { kv } = memoryKv();
    await using orders = await bench(ORDERS, {
      baseDir: FIXTURES,
      config: { currency: "EUR" },
      needs: { kv, blobs: memoryBlobs().blobs },
    });
    for (let batch = 0; batch < 20; batch++) {
      await Promise.all(
        Array.from({ length: 500 }, (_, index) =>
          orders.call("orders", "find", `${batch}-${index}`),
        ),
      );
    }
    await orders.call("orders", "find", "last");
    expect(kv.calls).toHaveLength(10_000);
    expect(kv.dropped).toBe(1);
    expect(kv.calls[0]?.input).toBe("order:0-1");
    expect(kv.calls.at(-1)?.input).toBe("order:last");
    expect(orders.dropped).toEqual({ events: 0, logs: 0, faults: 0 });
  });

  // @doc docs/guides/testing.md#the-bench
  test("a need without a stub, a stub of another connector, and a stub for no need fail with RACK_MANIFEST", async () => {
    const { kv } = memoryKv();
    const { blobs } = memoryBlobs();
    const missing = await bench(ORDERS, {
      baseDir: FIXTURES,
      config: { currency: "EUR" },
      needs: { kv },
    }).catch((error: unknown) => error);
    expect(missing).toBeInstanceOf(RackError);
    expect((missing as RackError).code).toBe("RACK_MANIFEST");
    expect((missing as RackError).message).toContain("blobs");

    const other = stub(Blobs, {});
    expect(
      await codeOf(
        bench(ORDERS, {
          baseDir: FIXTURES,
          config: { currency: "EUR" },
          needs: { kv: other, blobs },
        }),
      ),
    ).toBe("RACK_MANIFEST");
    expect(
      await codeOf(
        bench(ORDERS, {
          baseDir: FIXTURES,
          config: { currency: "EUR" },
          needs: { kv, blobs, cache: memoryKv().kv },
        }),
      ),
    ).toBe("RACK_MANIFEST");
    expect(existsSync(BENCHES)).toBe(false);
  });

  // @doc docs/guides/testing.md#the-bench
  test("otherwise bench() fails as start() does, for a bad configuration or a failed hook", async () => {
    const needs = { kv: memoryKv().kv, blobs: memoryBlobs().blobs };
    expect(await codeOf(bench(ORDERS, { baseDir: FIXTURES, config: {}, needs }))).toBe(
      "RACK_INVALID_CONFIG",
    );
    expect(
      await codeOf(
        bench("./devices/lifecycle.ts", { baseDir: FIXTURES, config: { failAt: "powerOn" } }),
      ),
    ).toBe("RACK_HOOK_FAILED");
    expect(existsSync(BENCHES)).toBe(false);
  });

  // @doc docs/guides/testing.md#the-bench
  // @decision .agents/decisions/261227_205737-start-options-in-the-manifest.md#the-field
  test("runs with the options of an app's manifest that a test spreads into its own", async () => {
    const manifest = rack("app", { options: { watchdog: 30_000 }, slots: {} });
    await using counter = await bench("./devices/counter.ts", {
      baseDir: FIXTURES,
      ...manifest.options,
    });
    const status = counter.rack.status().find((slot) => slot.name === counter.name);
    expect(status?.watchdogs.map(({ timeout }) => timeout)).toEqual([30_000]);
  });

  // @doc docs/guides/testing.md#stubs
  // @doc docs/guides/testing.md#crashes-and-hangs
  test("the device gets a stub's errors, bad output, and silence as a rack would give them", async () => {
    let aborted: unknown;
    const kv = stub(Kv, {
      set: () => {
        throw new RackError("RACK_LINK_DOWN", "the store is gone");
      },
      get: (key, call) => {
        if (key === "order:bad") return 42 as never;
        if (key === "order:fault") throw new Error("not a RackError");
        return new Promise<never>(() => {
          call.signal.addEventListener("abort", () => {
            aborted = call.signal.reason;
          });
        });
      },
    });
    await using orders = await bench(ORDERS, {
      baseDir: FIXTURES,
      config: { currency: "EUR" },
      needs: { kv, blobs: memoryBlobs().blobs },
      callTimeout: 300,
    });
    const slow = { timeout: 5_000 };
    expect(await codeOf(orders.call("orders", "create", { item: "tea", quantity: 1 }, slow))).toBe(
      "RACK_LINK_DOWN",
    );
    expect(await codeOf(orders.call("orders", "find", "bad", slow))).toBe("RACK_INVALID_OUTPUT");
    expect(await codeOf(orders.call("orders", "find", "fault", slow))).toBe("RACK_DEVICE_FAULT");
    expect(await codeOf(orders.call("orders", "find", "never", slow))).toBe("RACK_TIMEOUT");
    await waitFor(() => aborted !== undefined);
    expect(aborted).toBeInstanceOf(RackError);

    // Input that the connector's schema rejects fails at the stub, which records it.
    expect(await codeOf(orders.call("orders", "put", { key: "k", value: 5 }, slow))).toBe(
      "RACK_INVALID_INPUT",
    );
    expect(kv.calls.at(-1)).toEqual({
      member: "set",
      input: { key: "k", value: 5 },
      at: expect.any(Number),
    });
    // A member that the stub doesn't implement fails as a fault of the stand-in.
    const partial = stub(Kv, {});
    await using bare = await bench(ORDERS, {
      baseDir: FIXTURES,
      name: "bare",
      config: { currency: "EUR" },
      needs: { kv: partial, blobs: memoryBlobs().blobs },
    });
    expect(await codeOf(bare.call("orders", "find", "1"))).toBe("RACK_DEVICE_FAULT");
    expect(partial.calls).toHaveLength(1);
  });

  // A timer runs a longer delay after 1 ms, which failed every emit that the stub device didn't
  // answer within that millisecond, such as one of a key this long.
  // @doc docs/guides/testing.md#stubs
  // @doc docs/reference/limits.md#timeouts
  // @decision .agents/decisions/261210_222347-long-timeouts.md#tests
  test("an emit waits the bench's whole callTimeout, also one longer than a timer can wait", async () => {
    const { kv } = memoryKv();
    await using orders = await bench(ORDERS, {
      baseDir: FIXTURES,
      config: { currency: "EUR" },
      needs: { kv, blobs: memoryBlobs().blobs },
      callTimeout: 2 ** 31,
    });
    await kv.emit.changed({ key: "k".repeat(4_000_000) });
    const seen = (await orders.call("orders", "seen", undefined)) as string[];
    expect(seen.map((key) => key.length)).toEqual([4_000_000]);
    expect(await timerWarnings()).toEqual([]);
  });

  // Bun before 1.5.0 held back a channel's messages while expect().rejects or .resolves waited in
  // code that resumed from one of them, so that these waits lasted until the calls timed out.
  // @doc docs/guides/testing.md#members-of-a-bench
  test("expect().rejects and .resolves get the outcome of a call that follows an awaited one", async () => {
    const kv = stub(Kv, {
      get: () => null,
      set: ({ value }) => {
        if (value.includes("refused")) throw new RackError("RACK_LINK_DOWN", "the store refused");
      },
    });
    await using orders = await bench(ORDERS, {
      baseDir: FIXTURES,
      config: { currency: "EUR" },
      needs: { kv, blobs: memoryBlobs().blobs },
      callTimeout: 5_000,
    });
    const started = performance.now();
    // The device answers calls on its data channel.
    expect(await orders.call("orders", "create", { item: "tea", quantity: 1 })).toEqual({
      id: "1",
    });
    await expect(
      orders.call("orders", "create", { item: "refused", quantity: 1 }),
    ).rejects.toMatchObject({ code: "RACK_LINK_DOWN" });
    await expect(orders.call("orders", "count", undefined)).resolves.toBe(2);
    // Its Worker host answers requests, such as for its counters, on its control port.
    await orders.rack.metrics();
    await expect(orders.rack.metrics()).resolves.toHaveProperty("devices");
    expect(performance.now() - started).toBeLessThan(2_500);
  });

  // @doc docs/guides/testing.md#members-of-a-bench
  // @doc docs/guides/testing.md#crashes-and-hangs
  test("a hot swap carries the state, a restart doesn't, and a crash resets the device", async () => {
    await using orders = await bench(ORDERS, {
      baseDir: FIXTURES,
      config: { currency: "EUR" },
      needs: { kv: memoryKv().kv, blobs: memoryBlobs().blobs },
    });
    await orders.call("orders", "create", { item: "tea", quantity: 1 });
    await orders.call("orders", "create", { item: "milk", quantity: 1 });
    await orders.swap();
    expect(await orders.call("orders", "count", undefined)).toBe(2);
    expect(orders.rack.history("orders")[0]).toMatchObject({ mode: "hot", ok: true });
    // The new instance emitted from powerOn before it was installed, so the rack dropped it.
    expect(orders.logs).toContainEqual(
      expect.objectContaining({
        device: "orders",
        level: "warn",
        message: "dropped event orders.created from an instance that is not installed",
      }),
    );
    await waitFor(() => orders.events.length === 2);
    expect(orders.events.map((recorded) => recorded.payload)).toEqual([{ id: "1" }, { id: "2" }]);
    // Nothing changed on disk, so a reload replaces nothing.
    expect(await orders.reload()).toEqual([]);

    await orders.restart();
    expect(await orders.call("orders", "count", undefined)).toBe(0);

    await orders.call("orders", "crash", undefined);
    await waitFor(() => orders.faults.length > 0);
    expect(orders.faults[0]).toMatchObject({ reset: true, error: { code: "RACK_DEVICE_FAULT" } });
    await waitFor(
      () => orders.rack.status().find((slot) => slot.name === "orders")?.state === "online",
    );
    expect(await orders.call("orders", "count", undefined)).toBe(0);
  });

  // @doc docs/guides/testing.md#members-of-a-bench
  // @decision .agents/decisions/261211_073412-device-log-data.md#tests
  test("logs hold a device's log data as the rack writes it, and cut: true for data beyond the bound", async () => {
    await using logging = await bench("./devices/log-data.ts", { baseDir: FIXTURES });
    for (const kind of ["buffer-3", "lossy", "string"]) {
      expect(await logging.call("logs", "log", kind)).toBeNull();
    }
    const entry = (kind: string) =>
      waitFor(() =>
        logging.logs.find((each) => each.device === "log-data" && each.message === kind),
      );
    // A Buffer by its own toJSON, and a bigint, a Map, and a Date as JSON writes them.
    expect(await entry("buffer-3")).toMatchObject({ data: { type: "Buffer", data: [1, 2, 3] } });
    expect(await entry("lossy")).toMatchObject({
      data: { bigint: "12345678901234567890n", map: {}, date: "1970-01-01T00:00:00.000Z" },
    });
    const cut = await entry("string");
    expect(cut.cut).toBe(true);
    expect("data" in cut).toBe(false);
  });

  // @doc docs/guides/testing.md#members-of-a-bench
  test("a device's listener answers at the URL that status() shows", async () => {
    await using orders = await bench(ORDERS, {
      baseDir: FIXTURES,
      config: { currency: "EUR", serve: true },
      needs: { kv: memoryKv().kv, blobs: memoryBlobs().blobs },
    });
    const slot = orders.rack.status().find((entry) => entry.name === "orders");
    const url = slot?.listeners?.[0]?.url;
    expect(url).toBeString();
    expect(await fetch(url as string).then((response) => response.text())).toBe("0 orders");
  });

  // @doc docs/guides/testing.md#stubs
  // @doc docs/reference/limits.md#the-bench
  test("streams cross a stub read whole, up to 16 MiB", async () => {
    const { files, blobs } = memoryBlobs();
    await using orders = await bench(ORDERS, {
      baseDir: FIXTURES,
      config: { currency: "EUR" },
      needs: { kv: memoryKv().kv, blobs },
    });
    expect(await orders.call("orders", "upload", { name: "a.bin", bytes: bytesStream(MiB) })).toBe(
      MiB,
    );
    expect(files.get("a.bin")?.byteLength).toBe(MiB);
    const recorded = blobs.calls[0]?.input as { name: string; bytes: Uint8Array };
    expect(recorded.name).toBe("a.bin");
    expect(recorded.bytes).toBeInstanceOf(Uint8Array);
    expect(recorded.bytes.byteLength).toBe(MiB);

    const got = await orders.call<{ size: number; bytes: ReadableStream<Uint8Array> }>(
      "orders",
      "download",
      "a.bin",
    );
    expect(got.size).toBe(MiB);
    expect((await Bun.readableStreamToBytes(got.bytes)).byteLength).toBe(MiB);

    const over = 16 * MiB + 1;
    expect(
      await codeOf(orders.call("orders", "upload", { name: "b.bin", bytes: bytesStream(over) })),
    ).toBe("RACK_INVALID_INPUT");
    files.set("big.bin", new Uint8Array(over));
    expect(await codeOf(orders.call("orders", "download", "big.bin"))).toBe("RACK_INVALID_OUTPUT");
  });

  // @doc docs/guides/testing.md#members-of-a-bench
  test("await using stops the rack and deletes the bench's files", async () => {
    let running: RackHandle | undefined;
    {
      await using orders = await bench(ORDERS, {
        baseDir: FIXTURES,
        config: { currency: "EUR" },
        needs: { kv: memoryKv().kv, blobs: memoryBlobs().blobs },
      });
      running = orders.rack;
      expect(readdirSync(BENCHES)).toHaveLength(1);
    }
    expect(running.status()).toEqual([]);
    expect(existsSync(BENCHES)).toBe(false);
  });

  // @doc docs/guides/testing.md#the-bench
  test("a base directory of the test's own keeps the firmware, and serves again once removed", async () => {
    const baseDir = join(FIXTURES, ".rack", `base-${process.pid}`);
    // A device without a tsconfig.json above it, so that its build writes .rack/no-tsconfig.json.
    const echo = join(baseDir, "echo.ts");
    const source = [
      'import { connector, device, rpc } from "racku";',
      'import * as v from "valibot";',
      'const Echo = connector("test.echo/v1", { echo: rpc(v.string(), v.string()) });',
      "export default device({",
      '  model: "echo",',
      "  provides: { echo: Echo },",
      "  powerOn: () => ({ echo: { echo: (text: string) => text } }),",
      "});",
    ].join("\n");
    try {
      for (let round = 1; round <= 2; round++) {
        await Bun.write(echo, source);
        {
          await using echoes = await bench(echo, { baseDir });
          expect(await echoes.call("echo", "echo", `round ${round}`)).toBe(`round ${round}`);
        }
        // The bench deleted its own files, and left the firmware for the next run.
        expect(readdirSync(join(baseDir, ".rack")).sort()).toEqual([
          "firmware",
          "no-tsconfig.json",
        ]);
        // A test that wants a fresh one removes it; the next bench makes it again.
        await rm(baseDir, { recursive: true, force: true });
      }
    } finally {
      await rm(baseDir, { recursive: true, force: true });
    }
  });
});

// @doc docs/guides/testing.md#crashes-and-hangs
// @doc README.md#status
// @decision .agents/decisions/261119_205416-injected-faults.md#tests
describe("injected faults", () => {
  const online = (orders: { rack: RackHandle }) =>
    orders.rack.status().find((slot) => slot.name === "orders")?.state === "online";

  test("an injected crash resets the device through a real crash, without its state", async () => {
    await using orders = await bench(ORDERS, {
      baseDir: FIXTURES,
      config: { currency: "EUR" },
      needs: { kv: memoryKv().kv, blobs: memoryBlobs().blobs },
    });
    await orders.call("orders", "create", { item: "tea", quantity: 1 });
    expect(await orders.call("orders", "count", undefined)).toBe(1);
    await orders.injectFault("crash");
    await waitFor(() => orders.faults.length > 0);
    expect(orders.faults[0]).toMatchObject({ reset: true, error: { code: "RACK_DEVICE_FAULT" } });
    expect(orders.faults[0]?.error.message).toContain("injected crash");
    expect(orders.logs).toContainEqual(
      expect.objectContaining({ level: "warn", message: "orders: injecting a crash" }),
    );
    await waitFor(() => online(orders));
    expect(await orders.call("orders", "count", undefined)).toBe(0);
  });

  test("an injected hang ends with the bite of the event-loop watchdog, and the device serves again", async () => {
    await using orders = await bench(ORDERS, {
      baseDir: FIXTURES,
      config: { currency: "EUR" },
      needs: { kv: memoryKv().kv, blobs: memoryBlobs().blobs },
      watchdog: 1_000,
    });
    const before = Date.now();
    await orders.injectFault("hang");
    await waitFor(() => orders.faults.length > 0, 10_000);
    expect(orders.faults[0]).toMatchObject({
      reset: true,
      error: { code: "RACK_DEVICE_FAULT", data: { watchdog: "event loop", timeout: 1000 } },
    });
    // The watchdog bites between 1 and 1.25 times its timeout after its last feed; the rest is
    // the margin of a slow machine.
    expect((orders.faults[0]?.at ?? 0) - before).toBeLessThan(5_000);
    await waitFor(() => online(orders), 10_000);
    expect(await orders.call("orders", "count", undefined)).toBe(0);
  }, 20_000);

  // @doc docs/guides/testing.md#members-of-a-bench
  // @doc docs/reference/reports.md#errors-in-reports
  // @doc docs/reference/api.md#the-bench
  // @decision .agents/decisions/261210_222701-error-data-in-reports.md#tests
  test("faults hold errors in their reported form, as the rack's reports do", async () => {
    const dir = await mkdtemp(join(tmpdir(), "racku-armed-"));
    try {
      const armed = join(dir, "armed");
      await using data = await bench("./devices/error-data.ts", {
        baseDir: FIXTURES,
        config: { failAt: "activate", kind: "bigint", armed },
      });
      // The reset after the crash fails with a bigint in its error's data, a fault of its own.
      await Bun.write(armed, "armed");
      await data.injectFault("crash");
      await waitFor(() => data.faults.length === 2);
      expect(() => JSON.stringify(data.faults)).not.toThrow();
      expect(data.faults[1]?.error).toEqual({
        code: "RACK_HOOK_FAILED",
        message: "activate failed with data",
        data: { count: "12345678901234567890n" },
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

// A sled device's Worker runs in the rack's process, which a bench shares with the test runner:
// the test runner of Bun, up to 1.5.0, calls no process.on("uncaughtException") or
// process.on("unhandledRejection") of such a Worker, the fifth Bun bug under watch, so a device
// whose own code takes its errors with them crashes on each. Under rack start, the same device
// takes both and serves on, as test/reset.test.ts holds.
// @doc docs/guides/testing.md#crashes-and-hangs
// @doc docs/reference/reports.md#the-log
// @decision .agents/decisions/261216_032223-watching-a-fifth-bun-bug.md#what-racku-does
describe("a device's own process listeners", () => {
  test('in a test\'s own process, a sled device whose own code takes its errors with process.on("uncaughtException") and process.on("unhandledRejection") crashes on an error that it throws in a task, and on a rejection that it leaves, each once, and serves again', async () => {
    const dir = await mkdtemp(join(tmpdir(), "racku-once-"));
    try {
      await using own = await bench("./devices/own-listeners.ts", {
        baseDir: FIXTURES,
        config: { throwOnce: join(dir, "thrown"), rejectOnce: join(dir, "rejected") },
      });
      const slot = () => own.rack.status().find((each) => each.name === "own-listeners");
      await waitFor(() => own.faults.length === 2 && slot()?.state === "online", 10_000);
      expect(own.faults.map(({ reset, error }) => [reset, error.code])).toEqual([
        [true, "RACK_DEVICE_FAULT"],
        [true, "RACK_DEVICE_FAULT"],
      ]);
      // Bun's report of an error quotes the lines around it, which can hold the other error's
      // text, so its own line names it.
      const [thrown, rejected] = own.faults.map(({ error }) => error.message);
      expect(thrown).toStartWith("own-listeners: instance exited with code 1: ");
      expect(thrown).toContain("error: thrown on purpose");
      expect(rejected).toStartWith("own-listeners: instance exited with code 1: ");
      expect(rejected).toContain("error: rejected on purpose");
      // Neither listener ran: the device logs each error that one takes.
      expect(own.logs.filter((entry) => entry.message.startsWith("took "))).toEqual([]);
      expect(slot()?.crashes).toBe(2);
      expect(await own.call("echo", "echo", "again")).toBe("again");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 20_000);

  // @decision .agents/decisions/261216_221231-injected-crashes-and-own-listeners.md#what-an-injected-crash-does
  test.each(["chassis", "sled"] as const)(
    "an injected crash of a %s device under test whose own code takes uncaught exceptions is a fault with exit code 1, of which the device's listener takes nothing",
    async (form) => {
      const dir = await mkdtemp(join(tmpdir(), "racku-own-"));
      try {
        const exitFile = join(dir, "exit");
        await using own = await bench("./devices/own-listeners.ts", {
          baseDir: FIXTURES,
          form,
          config: { exitFile },
        });
        await own.injectFault("crash");
        const slot = () => own.rack.status().find((each) => each.name === "own-listeners");
        await waitFor(() => own.faults.length === 1 && slot()?.state === "online", 10_000);
        const message = own.faults[0]?.error.message;
        expect(message).toStartWith("own-listeners: instance exited with code 1: ");
        expect(message).toContain("error: injected crash");
        // Neither the device's listener nor racku's follow-up took it, which log that they did.
        const took = own.logs.filter((entry) => /\btook\b/.test(entry.message));
        expect(took.filter((entry) => !entry.message.includes(" crashed: "))).toEqual([]);
        expect(await readFile(exitFile, "utf8")).toBe("1");
        expect(await own.call("echo", "echo", "again")).toBe("again");
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  );
});

// The bench runs the device under test in the form that the test gives it, and its stubs and its
// probe sled, whose channel to the test's thread doesn't cross a process.
// @doc docs/guides/testing.md#the-bench
// @doc docs/reference/api.md#the-bench
// @decision .agents/decisions/261210_082430-chassis-form.md#executables-and-the-bench
// @decision .agents/decisions/261210_082430-chassis-form.md#tests
describe("a chassis device on the bench", () => {
  const ORDERS_FILE = join(FIXTURES, "devices", "orders.ts");

  /** A slot of the bench's rack, as `status()` reports it. */
  const slotOf = (running: RackHandle, name = "orders") =>
    running.status().find((slot) => slot.name === name) as SlotStatus;

  /** The ids of the processes whose start the log tells at `level`, with `device`. */
  const started = (logs: readonly LogEntry[], level: string, device: string) =>
    logs
      .filter(
        (entry) =>
          entry.level === level &&
          entry.device === device &&
          /^process \d+ started$/.test(entry.message),
      )
      .map((entry) => (entry.data as { pid: number }).pid);

  const orders = (options: { watchdog?: number } = {}) =>
    bench(ORDERS, {
      baseDir: FIXTURES,
      config: { currency: "EUR" },
      needs: { kv: memoryKv().kv, blobs: memoryBlobs().blobs },
      form: "chassis",
      ...options,
    });

  test('form: "chassis" runs the device in a child process of its own, after reading its file in another, and status() gives it its form and its process\'s id, and neither to its stubs and its probe, which run sled', async () => {
    const { store, kv } = memoryKv();
    await using running = await bench(ORDERS, {
      baseDir: FIXTURES,
      config: { currency: "EUR" },
      needs: { kv, blobs: memoryBlobs().blobs },
      form: "chassis",
    });
    expect(
      running.rack.status().map((slot) => [slot.name, slot.form ?? "sled", "pid" in slot]),
    ).toEqual([
      ["stub-kv", "sled", false],
      ["stub-blobs", "sled", false],
      ["orders", "chassis", true],
      ["probe", "sled", false],
    ]);
    const pid = slotOf(running.rack).pid as number;
    expect(pid).toBeGreaterThan(0);
    expect(pid).not.toBe(process.pid);
    expect(processState(pid)).toBe("running");
    expect(started(running.logs, "info", "orders")).toEqual([pid]);
    // The bench read the file in a child of its own, at debug, which ended before the rack started.
    const read = started(running.logs, "debug", ORDERS_FILE);
    expect(read).toHaveLength(1);
    expect(read).not.toContain(pid);
    expect(processState(read[0] as number)).toBe("gone");
    // The device's calls reach its stubs, its events the probe, and a stub's events the device,
    // across its process.
    expect(await running.call("orders", "create", { item: "tea", quantity: 2 })).toEqual({
      id: "1",
    });
    expect(JSON.parse(store.get("order:1") ?? "null")).toEqual({
      item: "tea",
      quantity: 2,
      currency: "EUR",
    });
    await waitFor(() => running.events.length > 0);
    expect(running.events).toEqual([
      { port: "orders", event: "created", payload: { id: "1" }, at: expect.any(Number) },
    ]);
    await kv.emit.changed({ key: "order:1" });
    await waitFor(
      async () => (await running.call<string[]>("orders", "seen", undefined)).length > 0,
    );
    expect(await running.call("orders", "seen", undefined)).toEqual(["order:1"]);
  });

  // @doc docs/guides/testing.md#crashes-and-hangs
  test("a swap, a restart, and the resets after an injected crash and an injected hang start the device in a child process of its own again", async () => {
    await using running = await orders({ watchdog: 1_000 });
    const pids = [slotOf(running.rack).pid as number];
    /** Waits for the device to serve, after `faults` faults, in a process that none before ran. */
    const again = async (faults: number) => {
      const slot = await waitFor(() => {
        const now = slotOf(running.rack);
        const fresh = now.pid !== undefined && !pids.includes(now.pid);
        return running.faults.length === faults && now.state === "online" && fresh && now;
      }, 10_000);
      expect(slot.form).toBe("chassis");
      expect(processState(slot.pid as number)).toBe("running");
      pids.push(slot.pid as number);
    };
    await running.call("orders", "create", { item: "tea", quantity: 1 });
    await running.swap();
    await again(0);
    // The hot swap hands the count over from one process to the next.
    expect(await running.call("orders", "count", undefined)).toBe(1);
    await running.restart();
    await again(0);
    expect(await running.call("orders", "count", undefined)).toBe(0);
    await running.injectFault("crash");
    await again(1);
    await running.injectFault("hang");
    await again(2);
    expect(running.faults.map(({ reset, error }) => [reset, error.code, error.data])).toEqual([
      [true, "RACK_DEVICE_FAULT", undefined],
      [true, "RACK_DEVICE_FAULT", { watchdog: "event loop", timeout: 1000 }],
    ]);
    expect(running.faults[0]?.error.message).toContain("injected crash");
    expect(await running.call("orders", "count", undefined)).toBe(0);
  }, 30_000);

  // A file whose loading throws in the test runner's process, as the guard of the chassis
  // fixtures has it, shows a reading by the error that it gives.
  test("a form other than sled and chassis fails with RACK_MANIFEST before anything loads", async () => {
    const source = "./chassis/aborts-at-load.ts";
    const formOf = async (form: unknown) => {
      const error = await errorOf(bench(source, { baseDir: FIXTURES, form: form as "sled" }));
      return [error.code, error.message];
    };
    expect(await formOf("process")).toEqual([
      "RACK_MANIFEST",
      'bench: form must be "sled" or "chassis", not "process"',
    ]);
    expect(await formOf(1)).toEqual([
      "RACK_MANIFEST",
      'bench: form must be "sled" or "chassis", not a number',
    ]);
    const [code, message] = await formOf("sled");
    expect(code).toBe("RACK_MANIFEST");
    expect(message).toContain("a chassis fixture refuses to abort the test runner");
    expect(existsSync(BENCHES)).toBe(false);
  });

  // A device that aborts its process as it loads, as a native extension that crashes would, aborts
  // its child; read sled, it would end the test runner's process, which the fixture's guard
  // refuses. A system that holds the exit back, as a handler of crash reports can, fails the
  // reading at its timeout, the default hookTimeout, which lets the late exit end the child before
  // the test ends.
  // @doc docs/reference/limits.md#chassis-devices
  test("abort() while the bench reads a chassis device's file rejects bench() with RACK_MANIFEST, and the test runner runs on", async () => {
    const error = await errorOf(
      bench("./chassis/aborts-at-load.ts", { baseDir: FIXTURES, form: "chassis" }),
    );
    expect(error.code).toBe("RACK_MANIFEST");
    const file = RegExp.escape(join(FIXTURES, "chassis", "aborts-at-load.ts"));
    const aborted = WINDOWS ? "exited with code 134" : "ended by SIGABRT";
    expect(error.message).toMatch(
      new RegExp(
        `^${file}: (?:instance process \\d+ ${aborted}|describe timed out after 30000 ms)$`,
      ),
    );
    expect(existsSync(BENCHES)).toBe(false);
  }, 120_000);

  // The test runner of Bun, up to 1.5.0, calls no process.on("uncaughtException") of a Worker of
  // its process, the fifth Bun bug under watch: so a frame that the bridge can't take ends the
  // bridge's Worker in a rack that a test starts, where under rack start the bridge catches it, as
  // test/chassis.test.ts holds.
  // Device code can write to its child's channel on Linux and macOS; on Windows, such a write
  // blocks, as the probes of the processes decision found.
  // @doc docs/reference/reports.md#the-log
  // @doc docs/reference/limits.md#chassis-devices
  // @decision .agents/decisions/261210_142909-chassis-processes.md#when-a-bridge-ends-without-ending-its-child
  // @decision .agents/decisions/261211_025602-chassis-details.md#a-bridge-that-doesnt-end-or-ends-too-soon
  // @decision .agents/decisions/261211_025602-chassis-details.md#crash-details
  // @decision .agents/decisions/261216_032223-watching-a-fifth-bun-bug.md#what-racku-does
  test.skipIf(WINDOWS)(
    "on Linux and macOS, in a test's process, a frame that a chassis device's process writes to its channel ends the bridge's Worker: the crash names the bridge's exit, the rack kills the process's group in the bridge's place and warns, the process stays a zombie, and the device starts again",
    async () => {
      await using native = await bench("./chassis/native.ts", {
        baseDir: FIXTURES,
        name: "nat",
        form: "chassis",
      });
      const pid = slotOf(native.rack, "nat").pid as number;
      // The frame can end the bridge before the call's answer crosses.
      await native.call("native", "frame", "corrupt").catch(() => undefined);
      await waitFor(() => {
        const now = slotOf(native.rack, "nat");
        return native.faults.length === 1 && now.state === "online" && now.pid !== pid;
      }, 10_000);
      expect(native.faults[0]).toMatchObject({ reset: true, error: { code: "RACK_DEVICE_FAULT" } });
      // Bun ends the error's text with a line break.
      expect(native.faults[0]?.error.message.trimEnd()).toBe(
        "nat: instance bridge exited with code 1: TypeError: Unable to deserialize data.",
      );
      expect(native.logs.filter((entry) => / bridge /.test(entry.message))).toEqual([
        {
          time: expect.any(Number),
          level: "warn",
          device: "nat",
          message: `process ${pid}: its bridge ended before it reported the process's exit, so the rack killed the process's group, and waits for the group to end`,
          data: { pid },
        },
        expect.objectContaining({
          level: "error",
          message: expect.stringMatching(/^nat crashed: bridge exited with code 1: TypeError: /),
        }),
      ]);
      // No thread of the rack reaps a process whose bridge's Worker has ended.
      expect(processState(pid)).toBe("zombie");
      expect(slotOf(native.rack, "nat")).toMatchObject({ form: "chassis", crashes: 1 });
      expect(await native.call("native", "echo", "again")).toBe("again");
    },
    20_000,
  );

  // The bench reads the device's file before it starts its rack, which warns at the device's boot,
  // as a rack does once at each start, through the seam of the process id that it takes as its own.
  // @doc docs/reference/reports.md#the-log
  // @decision .agents/decisions/261211_025602-chassis-details.md#the-log
  // @decision .agents/decisions/261211_025602-chassis-details.md#seams-for-tests
  test("a bench in a test process that runs as process 1 warns of it once", async () => {
    setSeams({ processId: 1 });
    try {
      await using running = await orders();
      expect(
        running.logs
          .filter((entry) => entry.message.startsWith("the rack runs as process 1,"))
          .map((entry) => [entry.level, entry.device ?? null]),
      ).toEqual([["warn", null]]);
      expect(started(running.logs, "debug", ORDERS_FILE)).toHaveLength(1);
    } finally {
      resetSeams();
    }
  });

  test("await using ends the device's child process, and leaves no child of the bench's", async () => {
    let pid = 0;
    let read = 0;
    {
      await using running = await orders();
      pid = slotOf(running.rack).pid as number;
      read = started(running.logs, "debug", ORDERS_FILE)[0] as number;
      expect(processState(pid)).toBe("running");
    }
    expect(processState(pid)).toBe("gone");
    expect(processState(read)).toBe("gone");
    expect(existsSync(BENCHES)).toBe(false);
  });
});
