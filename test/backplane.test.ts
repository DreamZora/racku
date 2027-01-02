/**
 * Tests for calls, errors, timeouts, cancellation, and events across the backplane.
 *
 * @decision .agents/decisions/261116_024226-backplane-links.md#rpc
 * @decision .agents/decisions/261116_024226-backplane-links.md#error-model
 * @decision .agents/decisions/261116_024226-backplane-links.md#events
 */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { type StartOptions, slot } from "racku";
import {
  codeOf,
  errorOf,
  type TempApp,
  tempApp,
  useRacks,
  useTimerWarnings,
  waitFor,
} from "./fixtures/app.ts";

const startRack = useRacks();
const timerWarnings = useTimerWarnings();

interface Relayed {
  ok: boolean;
  value: unknown;
  code?: string;
  message?: string;
  data?: unknown;
}

async function pair(options: StartOptions = {}) {
  const { running } = await startRack(
    { slots: { 1: slot("./devices/probe.ts"), 3: slot("./devices/relay.ts") } },
    options,
  );
  const relay = (member: string, input: unknown, extra: object = {}) =>
    running.call("relay.relay", "call", { member, input, ...extra }) as Promise<Relayed>;
  return { running, relay };
}

/** An app of a test's own. */
let app: TempApp | undefined;
afterEach(async () => {
  await app?.remove();
  app = undefined;
});

const NAP = `import { connector, rpc } from "racku";
import * as v from "valibot";

export const Nap = connector("nap/v1", { nap: rpc(v.string(), v.undefined()) });
`;
/** A device whose calls last until they are given up. */
const RESTS = `import { device } from "racku";
import { Nap } from "./nap.ts";

export default device({
  model: "rests",
  provides: { nap: Nap },
  powerOn: () => ({
    nap: {
      nap: (_how, { signal }) =>
        new Promise((resolve) => signal.addEventListener("abort", () => resolve(undefined))),
    },
  }),
});
`;
/** A device whose calls give up as their signal aborts, in the ways that there are. */
const GIVES_UP = `import { setTimeout as sleep } from "node:timers/promises";
import { device, RackError } from "racku";
import { Nap } from "./nap.ts";

export default device({
  model: "gives-up",
  needs: { below: Nap },
  provides: { nap: Nap },
  powerOn: (ctx) => ({
    nap: {
      async nap(how, { signal }) {
        if (how === "passes it on") await ctx.ports.below.nap(how, { signal });
        if (how === "hands it to a library") await sleep(60_000, undefined, { signal });
        await new Promise((resolve) => signal.addEventListener("abort", resolve));
        throw new RackError("GAVE_UP", "nobody waits for it");
      },
    },
  }),
});
`;

describe("RPC", () => {
  // @doc docs/reference/api.md#the-rack-handle
  test("rack.call reaches a port and returns its output", async () => {
    const { running } = await pair();
    expect(await running.call("probe.probe", "echo", { nested: [1, "two", null] })).toEqual({
      nested: [1, "two", null],
    });
  });

  // @doc docs/guides/devices.md#the-context
  test("devices call each other through the wiring", async () => {
    const { relay } = await pair();
    expect(await relay("double", 21)).toEqual({ ok: true, value: 42 });
  });

  // @doc docs/guides/devices.md#data-and-errors
  // @doc docs/reference/errors.md#rackerror
  test("a RackError thrown by a device reaches the caller with its code and data", async () => {
    const { running, relay } = await pair();
    const input = { code: "ORDER_NOT_FOUND", message: "no order 7", data: { id: 7 } };
    const error = await errorOf(running.call("probe.probe", "fail", input));
    expect([error.code, error.message, error.data]).toEqual([
      "ORDER_NOT_FOUND",
      "no order 7",
      { id: 7 },
    ]);
    // A device that calls through ctx.ports catches a RackError too.
    expect(await relay("fail", input)).toMatchObject({
      ok: false,
      code: "ORDER_NOT_FOUND",
      message: "no order 7",
      data: { id: 7 },
      instance: true,
    });
  });

  // Errors on the data bus keep their data as they were thrown, a bigint included: only reports
  // hold errors in their reported form.
  // @doc docs/guides/devices.md#data-and-errors
  // @doc docs/reference/errors.md#rackerror
  // @decision .agents/decisions/261210_222701-error-data-in-reports.md#errors-thrown-to-callers
  test("a RackError whose data holds a bigint reaches call() and a calling device with the bigint", async () => {
    const { running, relay } = await pair();
    const data = { count: 12345678901234567890n, nested: [Object(1n)] };
    const input = { code: "ORDER_TOO_BIG", message: "too big", data };
    const error = await errorOf(running.call("probe.probe", "fail", input));
    expect([error.code, error.message]).toEqual(["ORDER_TOO_BIG", "too big"]);
    const thrown = error.data as { count: unknown; nested: unknown[] };
    expect(thrown.count).toBe(12345678901234567890n);
    expect(BigInt.prototype.valueOf.call(thrown.nested[0])).toBe(1n);
    const relayed = await relay("fail", input);
    expect(relayed).toMatchObject({ ok: false, code: "ORDER_TOO_BIG", instance: true });
    expect((relayed.data as { count: unknown }).count).toBe(12345678901234567890n);
  });

  // @doc docs/guides/devices.md#data-and-errors
  // @doc docs/reference/errors.md#codes
  test("any other exception reaches the caller as RACK_DEVICE_FAULT with its message", async () => {
    const { running, relay } = await pair();
    const error = await errorOf(running.call("probe.probe", "fail", { message: "plain error" }));
    expect([error.code, error.message]).toEqual(["RACK_DEVICE_FAULT", "plain error"]);
    expect(await relay("fail", { message: "plain error" })).toMatchObject({
      code: "RACK_DEVICE_FAULT",
    });
  });

  // @decision .agents/decisions/261116_024226-backplane-links.md#where-validation-happens
  // @doc docs/guides/connectors.md#validation
  test("the provider validates input and output", async () => {
    const { running, relay } = await pair();
    expect(await codeOf(running.call("probe.probe", "double", "twenty"))).toBe(
      "RACK_INVALID_INPUT",
    );
    expect(await codeOf(running.call("probe.probe", "bad", undefined))).toBe("RACK_INVALID_OUTPUT");
    expect((await relay("double", "twenty")).code).toBe("RACK_INVALID_INPUT");
  });

  // @doc docs/guides/devices.md#data-and-errors
  // @doc docs/reference/errors.md#codes
  test("input that cannot be cloned fails with RACK_INVALID_INPUT", async () => {
    const { running } = await pair();
    expect(await codeOf(running.call("probe.probe", "echo", () => 1))).toBe("RACK_INVALID_INPUT");
  });

  // @doc docs/reference/errors.md#codes
  test("unknown addresses and members fail with RACK_NO_ROUTE", async () => {
    const { running } = await pair();
    for (const [address, method] of [
      ["ghost.probe", "echo"],
      ["probe.ghost", "echo"],
      ["probe.probe", "ghost"],
      ["probe.probe", "pinged"],
      ["not an address", "echo"],
    ]) {
      expect(await codeOf(running.call(address as string, method as string, 1))).toBe(
        "RACK_NO_ROUTE",
      );
    }
  });

  // @doc docs/guides/devices.md#a-device-file
  // @doc docs/reference/errors.md#codes
  test("the backplane times a call out and aborts the provider's call.signal", async () => {
    const { running, relay } = await pair();
    const result = await relay("wait", { ms: 5_000 }, { timeout: 50 });
    expect(result).toMatchObject({ ok: false, code: "RACK_TIMEOUT" });
    const aborts = await waitFor(async () => {
      const list = (await running.call("probe.probe", "aborts", undefined)) as string[];
      return list.length > 0 && list;
    });
    expect(["RACK_TIMEOUT", "RACK_CANCELLED"]).toContain(aborts[0] as string);
  });

  test("calls from outside the rack time out too", async () => {
    const { running } = await pair();
    const startedAt = Date.now();
    // The backplane's timer and the provider's deadline race; both report RACK_TIMEOUT.
    const error = await errorOf(
      running.call("probe.probe", "wait", { ms: 5_000 }, { timeout: 50 }),
    );
    expect(error.code).toBe("RACK_TIMEOUT");
    expect(Date.now() - startedAt).toBeLessThan(2_000);
  });

  // @doc docs/reference/errors.md#codes
  test("a call times out, too, when its provider's deadline comes first, whatever the implementation makes of its signal", async () => {
    app = await tempApp();
    await app.write("nap.ts", NAP);
    await app.write("rests.ts", RESTS);
    await app.write("gives-up.ts", GIVES_UP);
    const { running } = await startRack(
      { slots: { 1: slot("./rests.ts"), 2: slot("./gives-up.ts") } },
      { baseDir: app.dir },
    );
    for (const how of ["passes it on", "hands it to a library", "fails by itself"]) {
      // The caller's timer, which the call arms before it returns, comes only after the answer.
      const arm = globalThis.setTimeout;
      const late = (task: () => void, ms: number) => arm(task, ms + 60_000);
      const timer = spyOn(globalThis, "setTimeout").mockImplementation(late as typeof setTimeout);
      const call = running.call("gives-up.nap", "nap", how, { timeout: 20 });
      expect(timer).toHaveBeenCalledTimes(1);
      timer.mockRestore();
      const { code, message } = await errorOf(call);
      expect([code, message]).toEqual(["RACK_TIMEOUT", "gives-up.nap.nap: deadline passed"]);
    }
    // The provider counts what its implementation failed with.
    const counts = (await running.metrics()).devices.at(1)?.provides.nap?.nap;
    expect(counts).toMatchObject({
      errors: { RACK_CANCELLED: 1, RACK_DEVICE_FAULT: 1, GAVE_UP: 1 },
    });
  });

  // @doc docs/reference/api.md#start
  test("the default timeout is the rack's callTimeout", async () => {
    const { running } = await startRack(
      { slots: { 1: slot("./devices/probe.ts") } },
      { callTimeout: 60 },
    );
    expect(await codeOf(running.call("probe.probe", "wait", { ms: 5_000 }))).toBe("RACK_TIMEOUT");
  });

  // A timer runs a longer delay after 1 ms. The probe's wait fails as soon as its call.signal
  // aborts, so these calls hold the provider's deadline too, whose timer only aborts that signal.
  // @doc docs/reference/limits.md#timeouts
  // @doc docs/reference/api.md#start
  // @decision .agents/decisions/261210_222347-long-timeouts.md#tests
  test("a timeout longer than a timer can wait lets a call of 200 ms answer, from outside the rack and between devices", async () => {
    const long = 2 ** 31;
    const { running, relay } = await pair();
    expect(await running.call("probe.probe", "wait", { ms: 200 }, { timeout: long })).toBe("done");
    expect(await relay("wait", { ms: 200 }, { timeout: long })).toEqual({
      ok: true,
      value: "done",
    });
    // The provider waits what is left of its caller's deadline, which a millisecond in transit
    // brings within what a timer waits for a timeout of 2^31 ms: a timeout far beyond the bound
    // holds the provider's deadline whatever the transit.
    const far = 2 ** 32;
    expect(await running.call("probe.probe", "wait", { ms: 200 }, { timeout: far })).toBe("done");
    expect(await relay("wait", { ms: 200 }, { timeout: far })).toEqual({ ok: true, value: "done" });
    const defaults = await pair({ callTimeout: long });
    expect(await defaults.running.call("probe.probe", "wait", { ms: 200 })).toBe("done");
    expect(await defaults.relay("wait", { ms: 200 })).toEqual({ ok: true, value: "done" });
    expect(await running.call("probe.probe", "aborts", undefined)).toEqual([]);
    expect(await timerWarnings()).toEqual([]);
  });

  // @doc docs/reference/errors.md#codes
  test("a cancelled call fails at once with RACK_CANCELLED and aborts the provider", async () => {
    const { running, relay } = await pair();
    const startedAt = Date.now();
    const result = await relay("wait", { ms: 5_000 }, { cancelAfter: 30 });
    expect(result).toMatchObject({ ok: false, code: "RACK_CANCELLED" });
    expect(Date.now() - startedAt).toBeLessThan(2_000);
    const aborts = await waitFor(async () => {
      const list = (await running.call("probe.probe", "aborts", undefined)) as string[];
      return list.length > 0 && list;
    });
    expect(aborts).toEqual(["RACK_CANCELLED"]);
  });

  // @doc docs/reference/api.md#the-rack-handle
  test("callers outside the rack cancel with an AbortSignal", async () => {
    const { running } = await pair();
    const controller = new AbortController();
    const call = running.call("probe.probe", "wait", { ms: 5_000 }, { signal: controller.signal });
    setTimeout(() => controller.abort(), 30);
    expect(await codeOf(call)).toBe("RACK_CANCELLED");
    const aborted = new AbortController();
    aborted.abort();
    expect(await codeOf(running.call("probe.probe", "echo", 1, { signal: aborted.signal }))).toBe(
      "RACK_CANCELLED",
    );
  });

  test("call.deadline is the moment the call times out", async () => {
    const { running } = await pair();
    const before = Date.now();
    const deadline = (await running.call("probe.probe", "deadline", undefined, {
      timeout: 5_000,
    })) as number;
    expect(deadline).toBeGreaterThanOrEqual(before + 5_000);
    expect(deadline).toBeLessThanOrEqual(Date.now() + 5_000);
  });
});

describe("events", () => {
  // @doc docs/guides/devices.md#the-context
  test("subscribers receive events in emission order", async () => {
    const { running } = await pair();
    for (const n of [1, 2, 3, 4, 5]) await running.call("probe.probe", "ping", { n });
    const received = await waitFor(async () => {
      const list = (await running.call("relay.relay", "received", undefined)) as number[];
      return list.length === 5 && list;
    });
    expect(received).toEqual([1, 2, 3, 4, 5]);
  });

  // @doc docs/guides/connectors.md#validation
  test("an invalid payload rejects the emit with RACK_INVALID_OUTPUT", async () => {
    const { running } = await pair();
    expect(await running.call("probe.probe", "emitBad", undefined)).toBe("RACK_INVALID_OUTPUT");
  });
});
