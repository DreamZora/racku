/**
 * Tests for byte streams in calls: between devices on links, and through `rack.call()` on the
 * data channel.
 *
 * @decision .agents/decisions/261118_071155-backplane-streams.md#streams-in-calls
 * @decision .agents/decisions/261118_071155-backplane-streams.md#transport
 * @decision .agents/decisions/261118_071155-backplane-streams.md#flow-control
 * @decision .agents/decisions/261118_071155-backplane-streams.md#timeouts
 * @decision .agents/decisions/261118_071155-backplane-streams.md#cancellation-and-errors
 * @decision .agents/decisions/261118_071155-backplane-streams.md#swaps-and-resets
 * @decision .agents/decisions/261118_071155-backplane-streams.md#observation
 */
import { describe, expect, test } from "bun:test";
import {
  type CalledRpcMetrics,
  RackError,
  type RackHandle,
  type ServedRpcMetrics,
  slot,
} from "racku";
import { codeOf, errorOf, useRacks, useTimerWarnings, waitFor } from "./fixtures/app.ts";

const startRack = useRacks();
const timerWarnings = useTimerWarnings();

const RACK = {
  slots: { 1: slot("./devices/streamer.ts"), 3: slot("./devices/stream-client.ts") },
};

const KiB = 1024;
const MiB = 1024 * KiB;
/** The credit a receiving end grants, as the streams decision sets it. */
const WINDOW = 256 * KiB;

interface Report {
  firmware: string;
  produced: number;
  cancelled: string[];
  detached: number;
  consumeErrors: string[];
}

interface Read {
  ok: boolean;
  code: string | null;
  total: number;
  chunks: number;
  largest: number;
}

const report = (running: RackHandle) =>
  running.call("streamer.streams", "report", undefined) as Promise<Report>;

const produce = (running: RackHandle, args: Record<string, unknown>, options = {}) =>
  running.call("streamer.streams", "produce", args, options) as Promise<{
    size: number;
    bytes: ReadableStream<Uint8Array>;
  }>;

const client = (running: RackHandle, member: string, input: unknown) =>
  running.call("stream-client.client", member, input);

/** Reads a stream to its end and reports what came, or the code it failed with. */
async function readAll(
  stream: ReadableStream<Uint8Array>,
  options: { delay?: number; cancelAt?: number } = {},
): Promise<{ sizes: number[]; bytes: number[]; code: string | null }> {
  const reader = stream.getReader();
  const sizes: number[] = [];
  const bytes: number[] = [];
  try {
    for (;;) {
      if (options.cancelAt !== undefined && sizes.length >= options.cancelAt) {
        await reader.cancel();
        return { sizes, bytes, code: null };
      }
      if (options.delay) await Bun.sleep(options.delay);
      const { done, value } = await reader.read();
      if (done) return { sizes, bytes, code: null };
      sizes.push(value.byteLength);
      bytes.push(value[0] as number);
    }
  } catch (error) {
    return { sizes, bytes, code: error instanceof RackError ? error.code : String(error) };
  }
}

const sum = (values: number[]) => values.reduce((total, value) => total + value, 0);

/** A source in the test process that makes each chunk only when read, and records its end. */
function source(
  size: number,
  chunk: number,
  options: { delay?: number; stallAt?: number; fail?: unknown; junk?: boolean } = {},
) {
  const seen = { pulled: 0, cancelled: null as string | null };
  let index = 0;
  const stream = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        if (options.delay) await Bun.sleep(options.delay);
        if (options.stallAt !== undefined && index >= options.stallAt) {
          await new Promise(() => {});
        }
        if (options.junk) {
          controller.enqueue("not bytes" as unknown as Uint8Array);
          return;
        }
        if (options.fail !== undefined && index === 1) {
          controller.error(options.fail);
          return;
        }
        if (seen.pulled >= size) {
          controller.close();
          return;
        }
        const length = Math.min(chunk, size - seen.pulled);
        controller.enqueue(new Uint8Array(length).fill(1));
        seen.pulled += length;
        index++;
      },
      cancel(reason) {
        seen.cancelled = reason instanceof RackError ? reason.code : String(reason);
      },
    },
    { highWaterMark: 0 },
  );
  return { stream, seen };
}

const consume = (running: RackHandle, input: Record<string, unknown>, options = {}) =>
  running.call("streamer.streams", "consume", input, options) as Promise<{
    total: number;
    chunks: number;
    largest: number;
    sum: number;
    deadline: number;
    error: string | null;
  }>;

async function deviceMetrics(running: RackHandle, device: string) {
  const metrics = await running.metrics();
  const entry = metrics.devices.find((d) => d.device === device);
  if (entry === undefined) throw new Error(`no metrics for ${device}`);
  return entry;
}

// @doc docs/guides/data.md#streams
describe("streams in calls", () => {
  // README.md, "Streams": a request body streams to a device and a response body streams back.
  test("rack.call() streams an input to a device, and a result back", async () => {
    const { running } = await startRack(RACK);
    const upload = new Blob([new Uint8Array(3 * MiB).fill(2)]).stream();
    const consumed = await consume(running, { bytes: upload });
    expect([consumed.total, consumed.sum]).toEqual([3 * MiB, 6 * MiB]);
    const { bytes } = await produce(running, { size: 5 * MiB, chunk: 64 * KiB, fill: 7 });
    const read = await readAll(bytes);
    expect([sum(read.sizes), read.code, new Set(read.bytes)]).toEqual([
      5 * MiB,
      null,
      new Set([7]),
    ]);
    const echoed = await running.call(
      "streamer.streams",
      "echo",
      new Blob([new Uint8Array(MiB).fill(4)]).stream(),
    );
    expect(sum((await readAll(echoed as ReadableStream<Uint8Array>)).sizes)).toBe(MiB);
  });

  test("a connector of another schema library declares a stream as a ReadableStream instance", async () => {
    const { running } = await startRack({ slots: { 1: slot("./devices/zod-counter.ts") } });
    const bytes = new Blob([new Uint8Array(2 * MiB)]).stream();
    expect(await running.call("zod-counter.zod", "count", { bytes })).toBe(2 * MiB);
  });

  test("a call between devices streams its input, and its result streams back", async () => {
    const { running } = await startRack(RACK);
    const id = await client(running, "upload", { size: 2 * MiB, chunk: 100 * KiB });
    expect(await client(running, "finished", id)).toEqual({
      ok: true,
      code: null,
      total: 2 * MiB,
      // A provider sees no deadline for a call with an input stream.
      deadline: Number.POSITIVE_INFINITY,
      cancelled: null,
    });
    const opened = await client(running, "open", { args: { size: 5 * MiB, chunk: 64 * KiB } });
    expect(await client(running, "read", { id: opened })).toEqual({
      ok: true,
      code: null,
      total: 5 * MiB,
      chunks: 80,
      largest: 64 * KiB,
    });
  });

  // @doc docs/reference/limits.md#streams
  test("a slow reader slows the source, with at most the window in flight", async () => {
    const { running } = await startRack(RACK);
    const chunk = 64 * KiB;
    const { bytes } = await produce(running, { size: 16 * MiB, chunk });
    const reader = bytes.getReader();
    let taken = 0;
    for (let round = 0; round < 3; round++) {
      for (let i = 0; i < 5; i++) {
        const { value } = await reader.read();
        taken += value?.byteLength ?? 0;
      }
      await Bun.sleep(150);
      const { produced } = await report(running);
      expect(produced).toBeGreaterThan(taken);
      expect(produced - taken).toBeLessThanOrEqual(WINDOW + chunk);
    }
    await reader.cancel();
    // Between devices: a consumer that doesn't read lets its provider send the window only.
    const before = (await report(running)).produced;
    const opened = await client(running, "open", { args: { size: 16 * MiB, chunk } });
    await Bun.sleep(200);
    expect((await report(running)).produced - before).toBeLessThanOrEqual(WINDOW + chunk);
    const read = (await client(running, "read", { id: opened })) as Read;
    expect([read.code, read.total]).toEqual([null, 16 * MiB]);
  });

  // @doc docs/reference/limits.md#streams
  test("a chunk over 1 MiB arrives in pieces of at most 1 MiB, and sources keep their buffers", async () => {
    const { running } = await startRack(RACK);
    const big = await produce(running, { size: 3.5 * MiB, chunk: 3.5 * MiB });
    expect((await readAll(big.bytes)).sizes).toEqual([MiB, MiB, MiB, 0.5 * MiB]);
    // The source writes into one buffer for every chunk; each chunk arrives as it was sent.
    const reused = await produce(running, {
      size: 4 * 64 * KiB,
      chunk: 64 * KiB,
      fill: 10,
      reuse: true,
    });
    expect((await readAll(reused.bytes)).bytes).toEqual([10, 11, 12, 13]);
    expect((await report(running)).detached).toBe(0);
    // A source in the caller keeps its buffer too.
    const shared = new Uint8Array(64 * KiB);
    let round = 0;
    const upload = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          if (round === 2) {
            controller.close();
            return;
          }
          round++;
          shared.fill(round);
          controller.enqueue(shared);
        },
      },
      { highWaterMark: 0 },
    );
    const consumed = await consume(running, { bytes: upload });
    expect([consumed.total, consumed.sum, shared.buffer.detached]).toEqual([
      128 * KiB,
      64 * KiB * 3,
      false,
    ]);
  });

  test("a reader that cancels cancels the source with RACK_CANCELLED", async () => {
    const { running } = await startRack(RACK);
    const { bytes } = await produce(running, { size: 8 * MiB, chunk: 64 * KiB });
    await readAll(bytes, { cancelAt: 2 });
    await waitFor(async () => (await report(running)).cancelled.includes("RACK_CANCELLED"));
    const opened = await client(running, "open", { args: { size: 8 * MiB, chunk: 64 * KiB } });
    const read = (await client(running, "read", { id: opened, cancelAt: 3 })) as Read;
    expect([read.code, read.chunks]).toEqual([null, 3]);
    await waitFor(
      async () =>
        (await report(running)).cancelled.filter((c) => c === "RACK_CANCELLED").length === 2,
    );
  });

  test("the call's signal cancels its streams, also after the result has arrived", async () => {
    const { running } = await startRack(RACK);
    const controller = new AbortController();
    const { bytes } = await produce(
      running,
      { size: 8 * MiB, chunk: 64 * KiB },
      { signal: controller.signal },
    );
    const reader = bytes.getReader();
    await reader.read();
    controller.abort();
    expect(await codeOf(reader.read())).toBe("RACK_CANCELLED");
    await waitFor(async () => (await report(running)).cancelled.includes("RACK_CANCELLED"));
  });

  test("a source that fails errors the reader's stream with the source's code", async () => {
    const { running } = await startRack(RACK);
    const { bytes } = await produce(running, { size: MiB, chunk: 64 * KiB, failAt: 2 });
    expect(await readAll(bytes)).toMatchObject({
      sizes: [64 * KiB, 64 * KiB],
      code: "SOURCE_FAILED",
    });
    const opened = await client(running, "open", {
      args: { size: MiB, chunk: 64 * KiB, failAt: 1 },
    });
    expect(await client(running, "read", { id: opened })).toMatchObject({ code: "SOURCE_FAILED" });
    // A RackError keeps its code; any other error becomes RACK_DEVICE_FAULT.
    const coded = source(MiB, 64 * KiB, { fail: new RackError("UPLOAD_FAILED", "on purpose") });
    expect((await consume(running, { bytes: coded.stream })).error).toBe("UPLOAD_FAILED");
    const plain = source(MiB, 64 * KiB, { fail: new Error("on purpose") });
    expect((await consume(running, { bytes: plain.stream })).error).toBe("RACK_DEVICE_FAULT");
  });

  test("a chunk that isn't bytes fails the stream at both ends", async () => {
    const { running } = await startRack(RACK);
    const { bytes } = await produce(running, { size: MiB, chunk: 64 * KiB, junk: true });
    expect((await readAll(bytes)).code).toBe("RACK_INVALID_OUTPUT");
    await waitFor(async () => (await report(running)).cancelled.includes("RACK_INVALID_OUTPUT"));
    const junk = source(MiB, 64 * KiB, { junk: true });
    expect((await consume(running, { bytes: junk.stream })).error).toBe("RACK_INVALID_INPUT");
    expect(junk.seen.cancelled).toBe("RACK_INVALID_INPUT");
  });

  // @doc docs/reference/limits.md#timeouts
  test("a stream that moves nothing for streamTimeout fails with RACK_TIMEOUT at both ends", async () => {
    const { running } = await startRack(RACK);
    const stalled = await produce(
      running,
      { size: MiB, chunk: 64 * KiB, stall: true },
      { streamTimeout: 200 },
    );
    expect(await readAll(stalled.bytes)).toMatchObject({ sizes: [64 * KiB], code: "RACK_TIMEOUT" });
    await waitFor(async () => (await report(running)).cancelled.includes("RACK_TIMEOUT"));
    const upload = source(MiB, 64 * KiB, { stallAt: 1 });
    const consumed = await consume(running, { bytes: upload.stream }, { streamTimeout: 200 });
    expect([consumed.error, upload.seen.cancelled]).toEqual(["RACK_TIMEOUT", "RACK_TIMEOUT"]);
    // By default a stream idles as long as its call may take.
    const started = performance.now();
    const quiet = await produce(
      running,
      { size: MiB, chunk: 64 * KiB, stall: true },
      { timeout: 300 },
    );
    expect((await readAll(quiet.bytes)).code).toBe("RACK_TIMEOUT");
    expect(performance.now() - started).toBeLessThan(2_000);
    // A reader that never reads holds its window until the timeout.
    const opened = await client(running, "open", {
      args: { size: 8 * MiB, chunk: 64 * KiB },
      streamTimeout: 200,
    });
    await Bun.sleep(400);
    expect(await client(running, "read", { id: opened })).toMatchObject({ code: "RACK_TIMEOUT" });
  });

  // A timer runs a longer delay after 1 ms, which would fail a stream as soon as it paused.
  // @doc docs/reference/limits.md#timeouts
  // @decision .agents/decisions/261210_222347-long-timeouts.md#tests
  test("a streamTimeout longer than a timer can wait lets a stream that pauses for 200 ms go on, both ways and between devices", async () => {
    const { running } = await startRack(RACK);
    const long = { timeout: 2 ** 31, streamTimeout: 2 ** 31 };
    const size = 2 * 64 * KiB;
    // The device's source pauses before each chunk, and the test's reader before each read.
    const { bytes } = await produce(running, { size, chunk: 64 * KiB, delay: 200 }, long);
    const read = await readAll(bytes, { delay: 200 });
    expect([sum(read.sizes), read.code]).toEqual([size, null]);
    const upload = source(size, 64 * KiB, { delay: 200 });
    const consumed = await consume(running, { bytes: upload.stream, delay: 200 }, long);
    expect([consumed.total, consumed.error]).toEqual([size, null]);
    const id = await client(running, "upload", {
      size,
      chunk: 64 * KiB,
      sourceDelay: 200,
      ...long,
    });
    expect(await client(running, "finished", id)).toMatchObject({
      ok: true,
      code: null,
      total: size,
    });
    const opened = await client(running, "open", { args: { size, chunk: 64 * KiB }, ...long });
    expect(await client(running, "read", { id: opened, delay: 200 })).toMatchObject({
      ok: true,
      code: null,
      total: size,
    });
    expect(await timerWarnings()).toEqual([]);
  });

  test("a call with an input stream times out from the end of that stream", async () => {
    const { running } = await startRack(RACK);
    // 10 chunks 60 ms apart take longer than the timeout, which runs once they have all gone.
    const slow = await client(running, "upload", {
      size: 10 * 64 * KiB,
      chunk: 64 * KiB,
      sourceDelay: 60,
      timeout: 200,
    });
    expect(await client(running, "finished", slow)).toMatchObject({ ok: true, total: 640 * KiB });
    const late = await client(running, "upload", {
      size: 64 * KiB,
      chunk: 64 * KiB,
      after: 600,
      timeout: 200,
    });
    expect(await client(running, "finished", late)).toMatchObject({
      ok: false,
      code: "RACK_TIMEOUT",
    });
    const upload = source(10 * 64 * KiB, 64 * KiB, { delay: 60 });
    expect((await consume(running, { bytes: upload.stream }, { timeout: 200 })).total).toBe(
      640 * KiB,
    );
    const quick = source(64 * KiB, 64 * KiB);
    const timedOut = consume(running, { bytes: quick.stream, after: 600 }, { timeout: 200 });
    expect(await codeOf(timedOut)).toBe("RACK_TIMEOUT");
  });

  test("a provider that returns early cancels the rest of its input, and one that pipes it streams all of it", async () => {
    const { running } = await startRack(RACK);
    const upload = source(MiB, 64 * KiB);
    const consumed = await consume(running, { bytes: upload.stream, take: 1 });
    expect(consumed.total).toBe(64 * KiB);
    await waitFor(() => upload.seen.cancelled === "RACK_CANCELLED");
    expect(upload.seen.pulled).toBeLessThan(MiB);
    const piped = source(2 * MiB, 64 * KiB);
    const echoed = (await running.call(
      "streamer.streams",
      "echo",
      piped.stream,
    )) as ReadableStream<Uint8Array>;
    const read = await readAll(echoed);
    expect([sum(read.sizes), piped.seen.cancelled]).toEqual([2 * MiB, null]);
    // A reader that cancels the output cancels the input that it reads.
    const cancelled = source(8 * MiB, 64 * KiB);
    const again = (await running.call(
      "streamer.streams",
      "echo",
      cancelled.stream,
    )) as ReadableStream<Uint8Array>;
    await readAll(again, { cancelAt: 2 });
    await waitFor(() => cancelled.seen.cancelled === "RACK_CANCELLED");
  });

  // As the HTTP panel gives up a call whose device takes nothing of an upload for too long.
  test("a source that gives up its call as it is cancelled ends its stream once", async () => {
    const { running } = await startRack(RACK);
    const gaveUp = new AbortController();
    const bytes = new ReadableStream<Uint8Array>({
      pull: () => new Promise(() => {}),
      cancel: () => gaveUp.abort(),
    });
    const options = { streamTimeout: 100, signal: gaveUp.signal };
    expect(await codeOf(consume(running, { bytes }, options))).toBe("RACK_CANCELLED");
    const counted = (await running.metrics()).outside.ports["streamer.streams"]?.consume;
    expect(counted).toMatchObject({ kind: "rpc", pending: 0, errors: { RACK_CANCELLED: 1 } });
    expect((counted as CalledRpcMetrics).streams).toEqual({
      opened: 1,
      open: 0,
      bytesSent: 0,
      bytesReceived: 0,
      errors: { RACK_TIMEOUT: 1 },
    });
  });

  test("a call that fails before its provider reads its input cancels the stream at its source", async () => {
    const { running } = await startRack(RACK, { queueLimit: 1 });
    const invalid = source(MiB, 64 * KiB);
    const failed = consume(running, { bytes: invalid.stream, take: "all" });
    expect(await codeOf(failed)).toBe("RACK_INVALID_INPUT");
    await waitFor(() => invalid.seen.cancelled === "RACK_CANCELLED");
    const unknown = source(MiB, 64 * KiB);
    const unrouted = running.call("nobody.streams", "consume", { bytes: unknown.stream });
    expect(await codeOf(unrouted)).toBe("RACK_NO_ROUTE");
    expect(unknown.seen.cancelled).toBe("RACK_CANCELLED");
    // With queueLimit 1, a call that waits keeps the next one out.
    const slow = source(MiB, 64 * KiB, { delay: 100 });
    const first = consume(running, { bytes: slow.stream });
    const over = source(MiB, 64 * KiB);
    expect(await codeOf(consume(running, { bytes: over.stream }))).toBe("RACK_OVERLOADED");
    expect(over.seen.cancelled).toBe("RACK_CANCELLED");
    expect((await first).total).toBe(MiB);
    await running.stop();
    const down = source(MiB, 64 * KiB);
    expect(await codeOf(consume(running, { bytes: down.stream }))).toBe("RACK_LINK_DOWN");
    expect(down.seen.cancelled).toBe("RACK_CANCELLED");
  });

  test("streams nested deeper, two in one direction, and streams in events fail as values that can't be cloned", async () => {
    const { running } = await startRack(RACK);
    const one = source(MiB, 64 * KiB);
    const two = source(MiB, 64 * KiB);
    const both = consume(running, { bytes: one.stream, other: two.stream });
    expect(await codeOf(both)).toBe("RACK_INVALID_INPUT");
    expect([one.seen.cancelled, two.seen.cancelled]).toEqual(["RACK_CANCELLED", "RACK_CANCELLED"]);
    const nested = source(MiB, 64 * KiB);
    expect(await codeOf(consume(running, { bytes: { inner: nested.stream } }))).toBe(
      "RACK_INVALID_INPUT",
    );
    expect(await codeOf(running.call("streamer.streams", "bad", "two"))).toBe(
      "RACK_INVALID_OUTPUT",
    );
    await waitFor(
      async () =>
        (await report(running)).cancelled.filter((c) => c === "RACK_CANCELLED").length === 2,
    );
    expect(await codeOf(running.call("streamer.streams", "bad", "nested"))).toBe(
      "RACK_INVALID_OUTPUT",
    );
    expect(await codeOf(running.call("streamer.streams", "publish", undefined))).toBe(
      "RACK_INVALID_OUTPUT",
    );
  });

  test("a stream that comes with the result of a call given up just before is cancelled at its source, and never opens at the caller", async () => {
    const { running } = await startRack(RACK);
    expect(await client(running, "giveUp", undefined)).toBe("RACK_CANCELLED");
    await waitFor(async () => (await report(running)).cancelled.length > 0);
    expect((await report(running)).cancelled).toEqual(["RACK_CANCELLED"]);
    const { devices } = await running.metrics();
    const counters = devices.find((d) => d.device === "stream-client")?.needs.streams?.produce;
    expect(counters).toMatchObject({ calls: 1, ok: 0, errors: { RACK_CANCELLED: 1 }, pending: 0 });
    expect(counters).not.toHaveProperty("streams");
  });

  test("a call whose input or result can't be read fails alone, and ends", async () => {
    // With a queueLimit of 1, a call that hadn't ended would keep the next one out.
    const { running } = await startRack(RACK, { queueLimit: 1 });
    expect(await client(running, "unreadable", undefined)).toEqual([
      expect.stringContaining("revoked"),
      "RACK_CANCELLED",
      "Error: unreadable",
      "null",
    ]);
    const id = await client(running, "open", { args: { size: 8, chunk: 4 } });
    expect(await client(running, "read", { id })).toMatchObject({ code: null, total: 8 });
    const beside = source(MiB, 64 * KiB);
    const input = {
      get first() {
        throw new Error("unreadable");
      },
      bytes: beside.stream,
    };
    const refused = await consume(running, input as never).catch((error: unknown) => error);
    expect(String(refused)).toBe("Error: unreadable");
    expect(beside.seen.cancelled).toBe("RACK_CANCELLED");
    // Each counts as a call whose input wasn't valid, at a need as from outside the rack.
    const { devices, outside } = await running.metrics();
    const need = devices.find((d) => d.device === "stream-client")?.needs.streams;
    const errors = { RACK_INVALID_INPUT: 3 };
    expect(need?.consume).toMatchObject({ calls: 3, ok: 0, errors, pending: 0 });
    expect(outside.ports["streamer.streams"]?.consume).toMatchObject({
      ...{ calls: 1, ok: 0, errors: { RACK_INVALID_INPUT: 1 }, pending: 0 },
    });
    const failed = await errorOf(running.call("streamer.streams", "bad", "unreadable"));
    expect([failed.code, failed.message]).toEqual(["RACK_DEVICE_FAULT", "unreadable"]);
    expect((await report(running)).cancelled).toEqual(["RACK_CANCELLED"]);
    expect(running.status().find((s) => s.name === "streamer")?.crashes).toBe(0);
  });

  test("the streams counters, and active and pending while a stream is open", async () => {
    const { running } = await startRack(RACK);
    const opened = await client(running, "open", { args: { size: MiB, chunk: 64 * KiB } });
    await Bun.sleep(100);
    const called = () =>
      deviceMetrics(running, "stream-client").then(
        (m) => m.needs.streams?.produce as CalledRpcMetrics,
      );
    const servedOf = () =>
      deviceMetrics(running, "streamer").then(
        (m) => m.provides.streams?.produce as ServedRpcMetrics,
      );
    expect(await called()).toMatchObject({
      calls: 1,
      ok: 1,
      pending: 1,
      streams: { opened: 1, open: 1 },
    });
    expect(await servedOf()).toMatchObject({
      calls: 1,
      ok: 1,
      active: 1,
      streams: { opened: 1, open: 1 },
    });
    // The call has its result, so status() counts it no more, and a drain wouldn't wait for it.
    expect(running.status().find((s) => s.name === "streamer")?.inFlight).toBe(0);
    await client(running, "read", { id: opened, cancelAt: 4 });
    await waitFor(async () => (await servedOf()).active === 0);
    const after = await called();
    expect(after).toMatchObject({
      pending: 0,
      streams: { opened: 1, open: 0, bytesSent: 0, errors: { RACK_CANCELLED: 1 } },
    });
    // The pieces that arrived count, taken or not: at most the window more than were taken.
    expect(after.streams?.bytesReceived).toBeGreaterThanOrEqual(4 * 64 * KiB);
    expect(after.streams?.bytesReceived).toBeLessThanOrEqual(4 * 64 * KiB + WINDOW);
    const served = await servedOf();
    expect(served.streams).toMatchObject({
      opened: 1,
      open: 0,
      bytesReceived: 0,
      errors: { RACK_CANCELLED: 1 },
    });
    // What it sent: the pieces taken, and at most the window more.
    expect(served.streams?.bytesSent).toBeGreaterThanOrEqual(4 * 64 * KiB);
    expect(served.streams?.bytesSent).toBeLessThanOrEqual(4 * 64 * KiB + WINDOW);
    // Calls from outside the rack count their streams too.
    const { bytes } = await produce(running, { size: MiB, chunk: 64 * KiB });
    const outside = () =>
      running.metrics().then((m) => m.outside.ports["streamer.streams"]?.produce);
    expect(await outside()).toMatchObject({ pending: 1, streams: { opened: 1, open: 1 } });
    await readAll(bytes);
    expect(await outside()).toMatchObject({
      pending: 0,
      streams: { opened: 1, open: 0, bytesReceived: MiB, bytesSent: 0 },
    });
  });
});

// @doc docs/guides/data.md#streams
// @decision .agents/decisions/270102_051400-answers-that-stream-as-in-buns-server.md#decision
describe("a provider whose answer nobody takes any more", () => {
  type Started = Awaited<ReturnType<typeof startRack>>;
  const endless = { size: 1024 * MiB, chunk: 64 * KiB };
  /** The code it hears, as what ends the answer, which `end` does with the source's options. */
  const ends: [
    code: string,
    what: string,
    end: (started: Started, source: Record<string, unknown>) => Promise<unknown>,
  ][] = [
    [
      "RACK_CANCELLED",
      "its reader leaves",
      async ({ running }, source) => {
        const { bytes } = await produce(running, source);
        await readAll(bytes, { cancelAt: 2 });
      },
    ],
    [
      "READ_ENOUGH",
      "its reader leaves with a code of its own",
      async ({ running }, source) => {
        const { bytes } = await produce(running, source);
        await bytes.cancel(new RackError("READ_ENOUGH", "the reader has what it wanted"));
      },
    ],
    [
      "RACK_CANCELLED",
      "its caller gives up the call",
      async ({ running }, source) => {
        const { signal, abort } = giveUp();
        await produce(running, source, { signal });
        abort();
      },
    ],
    [
      "RACK_TIMEOUT",
      "nothing moves for streamTimeout",
      async ({ running }, source) => {
        const { bytes } = await produce(
          running,
          { ...source, stall: true },
          { streamTimeout: 200 },
        );
        await readAll(bytes);
      },
    ],
    [
      "RACK_INVALID_OUTPUT",
      "its source makes a chunk that isn't bytes",
      ({ running }, source) => produce(running, { ...source, junk: true }),
    ],
    [
      "RACK_LINK_DOWN",
      "the caller's device is unplugged",
      async ({ running }, source) => {
        await client(running, "open", { args: source });
        await running.unplug("stream-client");
      },
    ],
    [
      "RACK_DEVICE_FAULT",
      "the caller's device crashes",
      async ({ running }, source) => {
        await client(running, "open", { args: source });
        await client(running, "crash", undefined);
      },
    ],
  ];

  const giveUp = () => {
    const controller = new AbortController();
    return { signal: controller.signal, abort: () => controller.abort() };
  };
  const heard = ({ rec }: Started) =>
    rec.logs
      .filter((e) => e.device === "streamer" && e.message.startsWith("heard "))
      .map((e) => e.message.slice("heard ".length));
  const crashed = ({ rec }: Started) =>
    rec.logs.filter((e) => e.message.startsWith("streamer crashed"));

  for (const [code, what, end] of ends) {
    test(`hears its signal abort with ${code}, and then the cancel, as ${what}`, async () => {
      for (const closes of [false, true]) {
        const started = await startRack(RACK, { drainTimeout: 300 });
        await end(started, { ...endless, closes });
        // One that closes its source as the signal aborts, as handlers for Bun's server do, still
        // can, and hears no more.
        const wanted = closes ? [`signal ${code}`] : [`signal ${code}`, `cancel ${code}`];
        await waitFor(() => heard(started).length >= wanted.length);
        await started.running.call("streamer.streams", "report", undefined);
        expect(heard(started)).toEqual(wanted);
        expect(crashed(started)).toEqual([]);
      }
    });
  }

  test("hears so as well when its call fails once it has answered with a stream", async () => {
    const signal = "signal RACK_CANCELLED";
    const cancel = "cancel RACK_CANCELLED";
    for (const [how, wanted] of [
      ["two", [signal, signal, cancel, cancel]],
      ["unreadable", [signal, cancel]],
      // What the provider reads itself can't be cancelled, so that the signal alone says it.
      ["locked", [signal]],
    ] as const) {
      const started = await startRack(RACK);
      const { running } = started;
      await codeOf(running.call("streamer.streams", "bad", how));
      await waitFor(() => heard(started).length >= wanted.length);
      await running.call("streamer.streams", "report", undefined);
      expect(heard(started)).toEqual([...wanted]);
    }
  });

  test("hears nothing of it as its own instance ends, with all that runs in it", async () => {
    for (const how of ["swap", "restart"] as const) {
      const started = await startRack(RACK, { drainTimeout: 300 });
      const { running } = started;
      const { bytes } = await produce(running, { ...endless, delay: 20 });
      const read = readAll(bytes);
      await running[how]("streamer");
      expect(await read).toMatchObject({ code: "RACK_LINK_DOWN" });
      await running.call("streamer.streams", "report", undefined);
      expect(heard(started)).toEqual([]);
      expect(crashed(started)).toEqual([]);
    }
  });

  test("hears nothing once its source has ended, or failed, by itself", async () => {
    const started = await startRack(RACK);
    const { running } = started;
    const { signal, abort } = giveUp();
    const ended = await produce(running, { size: MiB, chunk: 64 * KiB }, { signal });
    expect(await readAll(ended.bytes)).toMatchObject({ code: null });
    const failed = await produce(running, { ...endless, failAt: 2 }, { signal });
    expect(await readAll(failed.bytes)).toMatchObject({ code: "SOURCE_FAILED" });
    abort();
    const opened = await client(running, "open", { args: { size: MiB, chunk: 64 * KiB } });
    expect(await client(running, "read", { id: opened })).toMatchObject({ code: null });
    await running.unplug("stream-client");
    await report(running);
    expect(heard(started)).toEqual([]);
  });
});

// @doc docs/guides/data.md#streams
describe("streams through swaps, faults, and holds", () => {
  test("a call held during a swap reads nothing of its input stream until it goes out", async () => {
    const { running, rec } = await startRack(RACK);
    await running.call("streamer.streams", "slowSnapshot", 600);
    const swapped = running.swap("streamer");
    await waitFor(() => rec.logs.some((e) => e.message === "hook" && e.device === "streamer"));
    const id = await client(running, "upload", { size: MiB, chunk: 64 * KiB });
    await waitFor(async () => {
      const metrics = await deviceMetrics(running, "stream-client");
      return (metrics.needs.streams?.consume as CalledRpcMetrics | undefined)?.queued === 1;
    });
    expect(await client(running, "pulled", id)).toBe(0);
    await swapped;
    expect(await client(running, "finished", id)).toMatchObject({ ok: true, total: MiB });
  });

  test("a retiring instance's open streams fail with RACK_LINK_DOWN at the end of its drain", async () => {
    const { running } = await startRack(RACK, { drainTimeout: 300 });
    const opened = await client(running, "open", { args: { size: 8 * MiB, chunk: 64 * KiB } });
    const { bytes } = await produce(running, { size: 8 * MiB, chunk: 64 * KiB });
    const started = performance.now();
    await running.swap("streamer");
    // The retirement waited for the open streams, as long as its drain may last.
    expect(performance.now() - started).toBeGreaterThanOrEqual(250);
    expect(await client(running, "read", { id: opened })).toMatchObject({ code: "RACK_LINK_DOWN" });
    expect((await readAll(bytes)).code).toBe("RACK_LINK_DOWN");
  });

  test("a stream that ends while its instance retires ends normally", async () => {
    const { running } = await startRack(RACK, { drainTimeout: 3_000 });
    const opened = await client(running, "open", { args: { size: 2 * MiB, chunk: 64 * KiB } });
    await Bun.sleep(50);
    const swapped = running.swap("streamer");
    await Bun.sleep(200);
    const read = client(running, "read", { id: opened });
    await swapped;
    expect(await read).toMatchObject({ code: null, total: 2 * MiB });
  });

  // @doc docs/guides/data.md#streams
  // A stream whose source has ended by then reaches its reader whole.
  test("a stream whose source has ended is read to its end once its instance is gone", async () => {
    const { running } = await startRack(RACK);
    // Within the window, so that the sources end before anything is read.
    const size = WINDOW / 2;
    const opened = await client(running, "open", { args: { size, chunk: 16 * KiB } });
    const { bytes } = await produce(running, { size, chunk: 16 * KiB });
    await waitFor(async () => (await report(running)).produced === 2 * size);
    await running.swap("streamer");
    expect(await client(running, "read", { id: opened })).toMatchObject({
      code: null,
      total: size,
    });
    const { sizes, code } = await readAll(bytes);
    expect({ code, total: sum(sizes) }).toEqual({ code: null, total: size });
  });

  // Bun takes at most 1,024 messages of a port in a row, so a busy main thread comes to the answer
  // of the drain, on the control port, before the rest of what waits on the data channel.
  test("the last pieces of a stream reach a busy main thread before their instance ends", async () => {
    const { running } = await startRack(RACK);
    const chunk = 16;
    const rest = 8_000 * chunk;
    const { bytes } = await produce(running, { size: WINDOW + rest, chunk });
    const swapped = running.swap("streamer");
    // The new instance has made nothing: once it answers, the old one waits for its stream alone.
    await waitFor(async () => (await report(running)).produced === 0);
    const reader = bytes.getReader();
    let total = 0;
    while (total < rest) total += (await reader.read()).value?.byteLength ?? rest;
    const until = performance.now() + 300;
    while (performance.now() < until) {
      // Busy on purpose: the source sends the rest and ends meanwhile, and its instance drains.
    }
    reader.releaseLock();
    const { sizes, code } = await readAll(bytes);
    expect({ code, total: total + sum(sizes) }).toEqual({ code: null, total: WINDOW + rest });
    await swapped;
  });

  test("a state handover isn't held by an open stream", async () => {
    const { running } = await startRack(RACK, { drainTimeout: 2_000 });
    const opened = await client(running, "open", { args: { size: 8 * MiB, chunk: 64 * KiB } });
    await Bun.sleep(100);
    const started = performance.now();
    const swapped = running.swap("streamer");
    // A new instance has made nothing yet: it is installed while the old stream is still open.
    await waitFor(async () => (await report(running)).produced === 0, 1_500);
    expect(performance.now() - started).toBeLessThan(1_500);
    await swapped;
    expect(await client(running, "read", { id: opened })).toMatchObject({ code: "RACK_LINK_DOWN" });
  });

  test("a restart cuts the open streams once the calls have returned", async () => {
    const { running } = await startRack(RACK, { drainTimeout: 5_000 });
    const opened = await client(running, "open", { args: { size: 8 * MiB, chunk: 64 * KiB } });
    await Bun.sleep(100);
    const started = performance.now();
    await running.restart("streamer", { cascade: false });
    expect(performance.now() - started).toBeLessThan(4_000);
    expect(await client(running, "read", { id: opened })).toMatchObject({ code: "RACK_LINK_DOWN" });
  });

  test("a cold swap cuts the open streams once the calls have returned", async () => {
    const { running } = await startRack(
      { slots: { 1: slot("./devices/streamer-cold.ts"), 3: slot("./devices/stream-client.ts") } },
      { drainTimeout: 5_000 },
    );
    const opened = await client(running, "open", { args: { size: 8 * MiB, chunk: 64 * KiB } });
    await Bun.sleep(100);
    const started = performance.now();
    await running.swap("streamer");
    expect(performance.now() - started).toBeLessThan(4_000);
    expect(await client(running, "read", { id: opened })).toMatchObject({ code: "RACK_LINK_DOWN" });
  });

  test("a provider that crashes fails its open streams with RACK_DEVICE_FAULT", async () => {
    const { running, rec } = await startRack(RACK);
    const opened = await client(running, "open", { args: { size: 8 * MiB, chunk: 64 * KiB } });
    const { bytes } = await produce(running, { size: 8 * MiB, chunk: 64 * KiB });
    const upload = await client(running, "upload", { size: 8 * MiB, chunk: 64 * KiB, delay: 50 });
    await Bun.sleep(100);
    await running.call("streamer.streams", "crash", undefined);
    // The Worker exits 10 ms after it answers; reading sooner could finish first.
    await waitFor(() => rec.logs.some((e) => e.message.startsWith("streamer crashed")));
    expect(await client(running, "read", { id: opened })).toMatchObject({
      code: "RACK_DEVICE_FAULT",
    });
    expect((await readAll(bytes)).code).toBe("RACK_DEVICE_FAULT");
    expect(await client(running, "finished", upload)).toMatchObject({
      ok: false,
      code: "RACK_DEVICE_FAULT",
      cancelled: "RACK_DEVICE_FAULT",
    });
  });

  test("a consumer that crashes cancels the streams of its calls with RACK_DEVICE_FAULT", async () => {
    const { running } = await startRack(RACK);
    await client(running, "open", { args: { size: 8 * MiB, chunk: 64 * KiB } });
    await client(running, "upload", { size: 8 * MiB, chunk: 64 * KiB, stallAt: 2 });
    await Bun.sleep(100);
    await client(running, "crash", undefined);
    await waitFor(async () => {
      const seen = await report(running);
      return (
        seen.cancelled.includes("RACK_DEVICE_FAULT") &&
        seen.consumeErrors.includes("RACK_DEVICE_FAULT")
      );
    });
  });

  test("a watchdog bite fails the open streams with RACK_DEVICE_FAULT", async () => {
    const { running } = await startRack(RACK, { watchdog: 1_000 });
    const opened = await client(running, "open", { args: { size: 8 * MiB, chunk: 64 * KiB } });
    await Bun.sleep(100);
    expect(await codeOf(running.call("streamer.streams", "block", 3_000))).toBe(
      "RACK_DEVICE_FAULT",
    );
    expect(await client(running, "read", { id: opened })).toMatchObject({
      code: "RACK_DEVICE_FAULT",
    });
  });

  test("a consumer that the rack ends as planned cancels its streams with RACK_LINK_DOWN", async () => {
    const { running } = await startRack(RACK, { drainTimeout: 300 });
    await client(running, "upload", { size: 8 * MiB, chunk: 64 * KiB, stallAt: 2 });
    await Bun.sleep(100);
    await running.unplug("stream-client");
    await waitFor(async () => (await report(running)).consumeErrors.includes("RACK_LINK_DOWN"));
  });
});
