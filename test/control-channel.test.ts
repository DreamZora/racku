/**
 * Tests for what the main thread takes from a device's Worker on its control port, where code
 * that took the port, as `devices/forger.ts` does by replacing a built-in of its Worker, can post
 * as well as the Worker host. A message of a kind, or with a field, that the host doesn't post is
 * dropped, with one warning for the instance, and can't end the rack, read past the instance's
 * shared counters, or change its watchdogs. What the host posts passes.
 *
 * The certificate in `fixtures/certs/blank.crt`, whose subject is empty, was made once with
 * `openssl req -x509 -newkey rsa:2048 -nodes -keyout blank.key -out blank.crt -days 36500
 * -subj "/" -addext "subjectAltName=critical,DNS:blank.test"`. Its key is public, and nothing
 * trusts it.
 *
 * @decision .agents/decisions/261122_011655-security-review-fixes.md#code-loading-and-the-files-the-rack-writes
 * @decision .agents/decisions/261210_082430-chassis-form.md#evidence
 * @decision .agents/decisions/261210_222556-worker-channels.md#the-control-channel
 */
import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { type RackHandle, rack, type SlotStatus, slot, start } from "racku";
import { writeLogData } from "../src/errors.ts";
import { isControlNotice } from "../src/protocol.ts";
import { errorOf, FIXTURES, Recorder, useRacks, waitFor } from "./fixtures/app.ts";

const startRack = useRacks();

afterEach(() => {
  delete process.env.RACKU_TEST_FORGER;
});

/**
 * Steers the next instances of the forger, which copy the environment as they start; the text
 * `<hole>` in a list leaves a hole there.
 */
function steer(value: Record<string, unknown>): void {
  process.env.RACKU_TEST_FORGER = JSON.stringify(value);
}

const RACK = { slots: { 1: slot("./devices/forger.ts") } };

const call = (running: RackHandle, member: string, input?: unknown) =>
  running.call("forger.forger", member, input);

/** What one refusal of the forger's asks held: the lengths and the ends of its texts. */
interface Refusal {
  message: number;
  messageEnd: string;
  listener: number;
  listenerEnd: string;
}

/**
 * What the forger's instance saw: the listeners its powerOn inherited, its answers, and what each
 * refusal held.
 */
const seen = async (running: RackHandle) =>
  (await call(running, "seen")) as { inherited: unknown; answers: string[]; refusals: Refusal[] };

function forger(running: RackHandle): SlotStatus {
  const status = running.status().find((s) => s.name === "forger");
  if (status === undefined) throw new Error("the rack has no forger");
  return status;
}

/** The warnings that a message of a Worker wasn't the host's, by default the forger's. */
const dropped = (rec: Recorder, device = "forger") =>
  rec.logs.filter(
    (entry) => entry.device === device && entry.message.startsWith("dropped a message"),
  );

/** Waits for the instance's warning, and checks that it is the only one and the device serves. */
async function droppedOnce(running: RackHandle, rec: Recorder): Promise<void> {
  await waitFor(() => dropped(rec).length > 0);
  expect(await call(running, "url")).toBeNull();
  expect(dropped(rec)).toEqual([expect.objectContaining({ level: "warn" })]);
  expect(forger(running)).toMatchObject({ state: "online", crashes: 0 });
}

/** FRU data of the forger as the host gives it, of which a test changes a field. */
const FRU = {
  model: "forger",
  name: "forger",
  height: 1,
  needs: {},
  provides: {},
  snapshot: false,
  restore: false,
  priority: 0,
  swap: "hot",
  computedNeeds: false,
};

describe("watchdog notices", () => {
  const armed = { name: "x", timeout: 1_000 };

  test.each([
    ["an index past the shared counters", { op: "watchdog", index: 100, armed }],
    ["the index of a listener's counter", { op: "watchdog", index: 16, armed }],
    ["the index of the event loop's counter", { op: "watchdog", index: -1, armed }],
    ["a cancel of the event loop's watchdog", { op: "watchdog", index: -1 }],
    ["an index that isn't whole", { op: "watchdog", index: 1.5, armed }],
    [
      "a timeout that isn't a number",
      { op: "watchdog", index: 0, armed: { ...armed, timeout: Number.NaN } },
    ],
    ["a timeout of 0", { op: "watchdog", index: 0, armed: { ...armed, timeout: 0 } }],
  ])("%s is dropped, and the device keeps its event-loop watchdog", async (_, notice) => {
    const { running, rec } = await startRack(RACK, { watchdog: 1_000 });
    expect(await call(running, "post", notice)).toBeNull();
    await droppedOnce(running, rec);
    // A watchdog checked every few milliseconds, and never fed, would have bitten by now.
    await Bun.sleep(100);
    expect(forger(running)).toMatchObject({ state: "online", crashes: 0 });
    expect(forger(running).watchdogs.map(({ name, timeout }) => [name, timeout])).toEqual([
      ["event loop", 1000],
    ]);
  });
});

describe("listener reports", () => {
  const report = { index: 0, url: "http://127.0.0.1:8080/", listening: true, certificates: [] };

  test.each([
    ["an index past the shared counters", [{ ...report, index: 100 }]],
    ["a URL that doesn't parse", [{ ...report, url: "not a url" }]],
    ["a URL of another kind", [{ ...report, url: "file:///listener" }]],
    ["a report that isn't an object", [null]],
    ["two reports of one index", [report, report]],
    [
      "a certificate whose subject isn't text",
      [{ ...report, certificates: [{ subject: 7, notAfter: 0 }] }],
    ],
    ["a list of certificates with holes", [{ ...report, certificates: new Array(2) }]],
  ])(
    "%s is dropped, status() works, and a crash afterward resets the device",
    async (_, listeners) => {
      const { running, rec } = await startRack(RACK);
      await call(running, "post", { op: "listeners", listeners });
      await droppedOnce(running, rec);
      expect(forger(running).listeners).toEqual([]);
      await call(running, "crash");
      await waitFor(() => forger(running).crashes === 1 && forger(running).state === "online");
      expect(await call(running, "url")).toBeNull();
    },
  );

  test("a report with a URL that doesn't parse is dropped, and a hot swap hands the listener over", async () => {
    steer({ serve: 1 });
    const { running, rec } = await startRack(RACK);
    const url = (await call(running, "url")) as string;
    await call(running, "post", { op: "listeners", listeners: [{ ...report, url: "not a url" }] });
    await waitFor(() => dropped(rec).length > 0);
    expect(forger(running).listeners.map((listener) => listener.url)).toEqual([url]);
    await running.swap("forger");
    expect(await call(running, "url")).toBe(url);
    expect(await (await fetch(url)).text()).toBe("forger");
  });

  test("the host's report of a certificate whose subject is empty passes, and its listener serves", async () => {
    const tls = { cert: "certs/blank.crt", key: "certs/blank.key" };
    const { running, rec } = await startRack({
      slots: { 1: slot("./devices/listener.ts", { config: { tls } }) },
    });
    const url = (await running.call("listener.control", "url", undefined)) as string;
    expect(url).toStartWith("https://");
    const listeners = running.status().find((s) => s.name === "listener")?.listeners ?? [];
    expect(listeners.map((listener) => listener.url)).toEqual([url]);
    // Bun reads no subject from such a certificate.
    const certificates = listeners[0]?.certificates ?? [];
    expect(certificates).toHaveLength(1);
    expect(certificates[0]?.subject).toBeUndefined();
    expect(certificates[0]?.notAfter).toBeGreaterThan(Date.now());
    const response = await fetch(new URL("/who", url), { tls: { rejectUnauthorized: false } });
    expect(response.status).toBe(200);
    expect(await response.text()).toStartWith("v1:");
    expect(dropped(rec, "listener")).toEqual([]);
  });
});

describe("asks", () => {
  const reserve = { kind: "reserve", hostname: "127.0.0.1", declared: 0, ordinal: 0, port: 40_000 };

  test.each([
    ["a host name without a conversion to text", { ...reserve, hostname: { toString: 1 } }],
    ["an empty host name", { ...reserve, hostname: "" }],
    ["a port past the last", { ...reserve, port: 70_000 }],
    ["a port of 0, which no listener gets", { ...reserve, port: 0 }],
    ["an ask of another kind", { ...reserve, kind: "release" }],
  ])("%s is dropped, and the rack serves on", async (_, ask) => {
    const { running, rec } = await startRack(RACK);
    await call(running, "post", { op: "ask", id: 1, ask });
    await droppedOnce(running, rec);
  });

  test("an ask after powerOn is dropped, and leaves the next instance no address", async () => {
    const { running, rec } = await startRack(RACK);
    await call(running, "post", { op: "ask", id: 1, ask: reserve });
    await droppedOnce(running, rec);
    await running.swap("forger");
    expect((await seen(running)).inherited).toEqual([]);
  });

  test("an ask in powerOn whose order is past an instance's 16 listeners is dropped, and leaves the next instance no address", async () => {
    // The device posts it as the powerOn request arrives, while the rack waits for the reply.
    steer({ replies: { powerOn: { op: "ask", ask: { ...reserve, ordinal: 16 } } } });
    const { running, rec } = await startRack(RACK);
    await droppedOnce(running, rec);
    await running.swap("forger");
    expect((await seen(running)).inherited).toEqual([]);
  });

  test("an instance's asks past its 16 listeners are refused, and the next inherits 16 addresses", async () => {
    steer({ asks: 20 });
    const { running, rec } = await startRack(RACK);
    const answers = [...Array(16).fill("ok"), ...Array(4).fill("RACK_HOOK_FAILED")];
    expect((await seen(running)).answers).toEqual(answers);
    await running.swap("forger");
    const after = await seen(running);
    expect(after.inherited).toHaveLength(16);
    expect(after.answers).toEqual(answers);
    expect(dropped(rec)).toEqual([]);
  });

  // @decision .agents/decisions/261118_070617-panels-as-devices.md#conflicts
  test("asks that repeat an address of the instance, or take a port it reserved, are refused, and the next instance inherits the first", async () => {
    const address = { hostname: "forged.test", declared: 0, ordinal: 0 };
    steer({
      asks: [
        { kind: "reserve", ...address, port: 40_000 },
        // The Worker host never asks for one address twice; this would move the first's port.
        { kind: "reserve", ...address, port: 40_001 },
        // Another address, on the port that the instance reserved for the first.
        { kind: "reserve", ...address, hostname: "other.test", port: 40_000 },
      ],
    });
    const { running, rec } = await startRack(RACK);
    const answers = ["ok", "RACK_HOOK_FAILED", "RACK_HOOK_FAILED"];
    expect((await seen(running)).answers).toEqual(answers);
    await running.swap("forger");
    const after = await seen(running);
    expect(after.inherited).toEqual([{ ...address, port: 40_000, held: false }]);
    expect(after.answers).toEqual(answers);
    expect(dropped(rec)).toEqual([]);
  });

  // The rack and the instance cut the host name before they join it into a refusal, which goes
  // back to the device's thread.
  // @doc docs/reference/reports.md#errors-in-reports
  // @doc docs/reference/limits.md#supervision-and-history
  // @decision .agents/decisions/261212_044259-log-entry-bounds.md#tests
  test("refusals of an ask whose host name has 20,000 characters, asked twice or past the 16 listeners, hold 16,384 of them", async () => {
    // The forger makes the host name, so that the environment doesn't carry it.
    const address = { kind: "reserve", hostname: "<hostname:20000>", declared: 0, ordinal: 0 };
    const others = Array.from({ length: 14 }, (_, index) => {
      const port = 40_002 + index;
      return {
        kind: "reserve",
        hostname: `forged-${index}.test`,
        declared: port,
        ordinal: 0,
        port,
      };
    });
    steer({
      asks: [
        { ...address, port: 40_000 },
        // The same address again, which the Worker host never asks for.
        { ...address, port: 40_001 },
        ...others,
        // The 17th ask of the instance, past its 16 listeners.
        { ...address, declared: 40_016, port: 40_016 },
      ],
    });
    const { running, rec } = await startRack(RACK);
    const { answers, refusals } = await seen(running);
    expect(answers).toEqual([
      "ok",
      "RACK_HOOK_FAILED",
      ...Array(14).fill("ok"),
      "RACK_HOOK_FAILED",
    ]);
    const host = `${"h".repeat(16_383)}…`;
    const twice = `forger: ctx.serve: the instance asked twice for listener 0 of ${host}:0`;
    const limit = "forger: ctx.serve: an instance has at most 16 listeners";
    expect(refusals).toEqual([
      {
        message: twice.length,
        messageEnd: twice.slice(-16),
        listener: `${host}:40001`.length,
        listenerEnd: `${host}:40001`.slice(-16),
      },
      {
        message: limit.length,
        messageEnd: limit.slice(-16),
        listener: `${host}:40016`.length,
        listenerEnd: `${host}:40016`.slice(-16),
      },
    ]);
    expect(dropped(rec)).toEqual([]);
  });

  // @doc docs/reference/limits.md#listeners
  test("listeners that ctx.serve opens at once past an instance's 16 fail its powerOn", async () => {
    steer({ serve: 17 });
    const rec = new Recorder();
    const error = await errorOf(
      start(rack("test", RACK), { baseDir: FIXTURES, logger: rec.logger }),
    );
    expect(error.code).toBe("RACK_HOOK_FAILED");
    expect(error.message).toContain("ctx.serve: an instance has at most 16 listeners");
    expect(dropped(rec)).toEqual([]);
  });
});

describe("replies", () => {
  test.each([
    ["an id that isn't whole", { id: 1.5, ok: true, value: null }],
    ["an op that is undefined", { op: undefined, id: 1, ok: true, value: null }],
    ["an error code that isn't text", { id: 1, ok: false, error: { code: 7, message: "seven" } }],
    [
      "an error message without a conversion to text",
      { id: 1, ok: false, error: { code: "TEST", message: { toString: 1 } } },
    ],
  ])("a reply with %s is dropped", async (_, reply) => {
    const { running, rec } = await startRack(RACK);
    await call(running, "post", reply);
    await droppedOnce(running, rec);
  });

  test("a failed reply to a hook, ahead of the host's, whose message has no conversion to text is dropped", async () => {
    steer({
      replies: { activate: { ok: false, error: { code: "TEST", message: { toString: 1 } } } },
    });
    const { running, rec } = await startRack(RACK);
    await droppedOnce(running, rec);
  });

  test("a reply to boot whose value isn't FRU data fails the boot at once", async () => {
    steer({ boot: { ok: true, value: { model: "forger", name: { toString: 1 } } } });
    const error = await errorOf(startRack(RACK));
    expect(error.code).toBe("RACK_MANIFEST");
    expect(error.message).toContain("boot answered with FRU data whose name is malformed");
  });

  test("a reply to boot that names another device fails the boot, so a reset that gets one ends faulted", async () => {
    const { running, rec } = await startRack(RACK);
    steer({ boot: { ok: true, value: { ...FRU, name: "impostor" } } });
    await call(running, "crash");
    await waitFor(() => forger(running).state === "faulted");
    expect(forger(running).error?.message).toContain(
      'boot answered with FRU data that names "impostor", not "forger"',
    );
    expect(rec.logs.filter((entry) => entry.device === "impostor")).toEqual([]);
  });

  test("a reply to describe whose value isn't FRU data fails the swap at once", async () => {
    const { running } = await startRack(RACK);
    // A swap first describes the new firmware, which is the first request of a Worker of its own.
    steer({ boot: { ok: true, value: { ...FRU, height: 0 } } });
    const error = await errorOf(running.swap("forger"));
    expect(error.code).toBe("RACK_SWAP_REJECTED");
    expect(error.message).toContain("describe answered with FRU data whose height is malformed");
    expect(await call(running, "url")).toBeNull();
  });

  test("a device file whose default export skips device() fails to boot at once, naming the field", async () => {
    const error = await errorOf(
      startRack({ slots: { 1: slot("./devices/hand-made.ts", { name: "hand-made" }) } }),
    );
    expect(error.code).toBe("RACK_MANIFEST");
    expect(error.message).toContain(
      "hand-made: boot answered with FRU data whose height is malformed",
    );
  });

  test("a reply to metrics that names another device is dropped, and the host's counts", async () => {
    const loop = { delayMs: 0, maxDelayMs: 0 };
    const value = { device: "impostor", since: 0, loop, provides: {}, needs: {} };
    steer({ replies: { metrics: { ok: true, value } } });
    const { running, rec } = await startRack(RACK);
    const { devices } = await running.metrics();
    expect(devices.map((entry) => entry.device)).toEqual(["forger"]);
    expect(devices[0]?.provides.forger?.post).toMatchObject({ kind: "rpc", calls: 0 });
    await droppedOnce(running, rec);
  });

  test.each([
    ["URLs that aren't listeners'", ["not a url"]],
    ["a hole", ["<hole>"]],
  ])("a reply to listen with %s is dropped, and the rack logs the host's", async (_, value) => {
    steer({ serve: 1, replies: { listen: { ok: true, value } } });
    const { running, rec } = await startRack(RACK);
    const url = await call(running, "url");
    const listening = rec.logs.filter(
      (entry) => entry.device === "forger" && entry.message === "listening",
    );
    expect(listening.map((entry) => entry.data)).toEqual([{ url }]);
    expect(dropped(rec)).toEqual([expect.objectContaining({ level: "warn" })]);
  });
});

// The main thread takes a log notice's data only as JSON text within the bound of a device's log
// data, as the Worker host writes it in the device's thread, of which JSON writes no more, and its
// message within the bound of a log entry's message, as the Worker host cuts it.
// @doc docs/reference/reports.md#the-log
// @doc docs/reference/limits.md#dropped-messages
// @doc docs/reference/limits.md#supervision-and-history
// @decision .agents/decisions/261211_073412-device-log-data.md#what-the-main-thread-takes
// @decision .agents/decisions/261211_073412-device-log-data.md#tests
// @decision .agents/decisions/261212_044259-log-entry-bounds.md#what-the-main-thread-takes
// @decision .agents/decisions/261212_044259-log-entry-bounds.md#tests
describe("log notices", () => {
  const notice = { op: "log", level: "info", message: "forged" };
  const forged = (rec: Recorder) => rec.logs.filter((entry) => entry.message === "forged");

  test.each([
    ["a notice whose data is an object", { ...notice, data: { a: 1 } }],
    ["a notice whose data is a number", { ...notice, data: 7 }],
    [
      "a notice whose data is a text of 4,097 characters",
      { ...notice, data: JSON.stringify("x".repeat(4_095)) },
    ],
    ["a notice whose data is a text that JSON doesn't take", { ...notice, data: '{"a":' }],
    ['a notice whose cut is "yes"', { ...notice, cut: "yes" }],
    // Texts of 4,096 characters, which JSON writes again in 18,019 and in 24,566.
    [
      "a notice whose data is 819 numbers written 1e20",
      { ...notice, data: `[${Array(819).fill("1e20").join(",")}]` },
    ],
    [
      "a notice whose data is 4,094 lone surrogates written raw",
      { ...notice, data: `"${"\ud800".repeat(4_094)}"` },
    ],
  ])("%s is dropped, with the one warning", async (_, message) => {
    const { running, rec } = await startRack(RACK);
    await call(running, "post", message);
    await droppedOnce(running, rec);
    expect(forged(rec)).toEqual([]);
  });

  test("a notice whose data is a text of 4,096 characters passes, and the logger gets the data that it holds", async () => {
    const { running, rec } = await startRack(RACK);
    const data = JSON.stringify("x".repeat(4_094));
    expect(data).toHaveLength(4_096);
    await call(running, "post", { ...notice, data });
    const entry = await waitFor(() => forged(rec)[0]);
    expect(entry).toMatchObject({ level: "info", device: "forger", data: "x".repeat(4_094) });
    expect("cut" in entry).toBe(false);
    expect(dropped(rec)).toEqual([]);
  });

  test("a notice whose message takes 16,385 characters is dropped, with the one warning, and one of 16,384 passes", async () => {
    const { running, rec } = await startRack(RACK);
    await call(running, "post", { ...notice, message: "x".repeat(16_384) });
    const passed = await waitFor(() => rec.logs.find((entry) => entry.message.startsWith("x")));
    expect([passed.device, passed.message.length]).toEqual(["forger", 16_384]);
    expect(dropped(rec)).toEqual([]);
    await call(running, "post", { ...notice, message: "y".repeat(16_385) });
    await droppedOnce(running, rec);
    expect(rec.logs.filter((entry) => entry.message.startsWith("y"))).toEqual([]);
  });

  test("a notice whose data JSON writes again with its keys in another order passes, and the logger gets them in the order of JSON.parse", async () => {
    const { running, rec } = await startRack(RACK);
    await call(running, "post", { ...notice, data: '{"b":1,"1":2}' });
    const entry = await waitFor(() => forged(rec)[0]);
    expect(entry.data).toEqual({ 1: 2, b: 1 });
    expect(Object.keys(entry.data as object)).toEqual(["1", "b"]);
    expect(dropped(rec)).toEqual([]);
  });

  test("the Worker host's texts pass: what writeLogData() writes of a proxy whose ownKeys lists b before 1, and of a module namespace with exports named 10 and 9", async () => {
    const proxy = new Proxy({ b: 1, 1: 2 }, { ownKeys: () => ["b", "1"] });
    const namespace = await import("./fixtures/index-exports.ts");
    const written = [writeLogData(proxy), writeLogData(namespace)];
    expect(written).toEqual([{ data: '{"b":1,"1":2}' }, { data: '{"10":10,"9":9}' }]);
    for (const data of written) {
      expect(isControlNotice({ op: "log", level: "info", message: "m", ...data })).toBe(true);
    }
  });
});

describe("the two channels' warnings", () => {
  // @doc docs/reference/reports.md#the-log
  // @doc docs/reference/limits.md#dropped-messages
  test("a library's post on the Worker's own channel and a message on the control port that the host doesn't send each warn once, apart", async () => {
    // The device posts through parentPort as its firmware loads, as a library may.
    steer({ library: true });
    const { running, rec } = await startRack(RACK);
    for (const level of ["loud", "louder"]) {
      await call(running, "post", { op: "log", level, message: 42 });
    }
    await waitFor(() => rec.logs.filter((entry) => entry.message.startsWith("dropped")).length > 1);
    // Time for further warnings, which mustn't come.
    await Bun.sleep(50);
    const warnings = rec.logs.filter((entry) => entry.message.startsWith("dropped"));
    // Until its boot answers, the rack names the device by its file's path.
    expect(warnings.map(({ level, device, message }) => [level, device, message])).toEqual([
      [
        "warn",
        join(FIXTURES, "devices", "forger.ts"),
        "dropped a message that the device posted on its Worker's channel",
      ],
      [
        "warn",
        "forger",
        "dropped a message on the device's control port that its Worker host doesn't send",
      ],
    ]);
    expect(forger(running)).toMatchObject({ state: "online", crashes: 0 });
  });

  // @doc docs/reference/reports.md#the-log
  test("a message on the control port ahead of the reply to the request that loads the device names its file while the rack loads it without a name: at start, and before a swap", async () => {
    // A reply whose ok isn't a boolean is no message of the host's.
    steer({ boot: { ok: "maybe" } });
    const { running, rec } = await startRack(RACK);
    await running.swap("forger");
    const path = join(FIXTURES, "devices", "forger.ts");
    const warnings = rec.logs.filter(
      (entry) =>
        entry.message ===
        "dropped a message on the device's control port that its Worker host doesn't send",
    );
    // The first instance until its boot answers, the one that the swap only inspects, and the
    // one that it installs, which the slot's name names from the start.
    expect(warnings.map(({ level, device }) => [level, device])).toEqual([
      ["warn", path],
      ["warn", path],
      ["warn", "forger"],
    ]);
    expect(forger(running)).toMatchObject({ state: "online", crashes: 0 });
  });
});

describe("the chassis bridge's notices", () => {
  // Only a chassis instance takes its bridge's notices, from the bridge's own Worker; a sled
  // Worker that posts one posts what its Worker host doesn't send. What a chassis device's code
  // that posts them gets, test/chassis.test.ts checks: "a chassis device whose code posts the
  // notices of its bridge on its control port has them dropped, …".
  // @doc docs/reference/reports.md#the-log
  // @decision .agents/decisions/261211_025602-chassis-details.md#what-the-relays-check
  test("a sled device that posts the notices of a chassis bridge on its control port is dropped as foreign, with one warning, and gets no process id, and nothing ends", async () => {
    const { running, rec } = await startRack({
      slots: { 1: slot("./devices/forger.ts", { form: "sled" }) },
    });
    const notices = [
      { op: "chassis", kind: "spawned", pid: 1 },
      {
        op: "chassis",
        kind: "exited",
        detail: "forged",
        code: 0,
        signal: null,
        group: "killed",
      },
      { op: "chassis", kind: "ended" },
    ];
    for (const notice of notices) expect(await call(running, "post", notice)).toBeNull();
    await droppedOnce(running, rec);
    await Bun.sleep(50);
    expect(dropped(rec)).toEqual([
      expect.objectContaining({
        message: "dropped a message on the device's control port that its Worker host doesn't send",
      }),
    ]);
    const status = forger(running);
    expect("pid" in status || "form" in status).toBe(false);
    expect(rec.logs.filter((entry) => /^process \d+ /.test(entry.message))).toEqual([]);
    expect(await call(running, "url")).toBeNull();
  });
});

describe("errors whose message or code isn't text", () => {
  test("a hook that throws one fails with its message as text", async () => {
    steer({ fail: "activate" });
    const error = await errorOf(startRack(RACK));
    expect(error.code).toBe("RACK_HOOK_FAILED");
    expect(error.message).toContain("activate failed: [object Object]");
  });

  test("a call that throws one fails with RACK_DEVICE_FAULT and its message as text", async () => {
    const { running, rec } = await startRack(RACK);
    const untextual = await errorOf(call(running, "fail", "message"));
    expect([untextual.code, untextual.message]).toEqual(["RACK_DEVICE_FAULT", "[object Object]"]);
    const codeless = await errorOf(call(running, "fail", "code"));
    expect([codeless.code, codeless.message]).toEqual([
      "RACK_DEVICE_FAULT",
      "a code that isn't text",
    ]);
    expect(dropped(rec)).toEqual([]);
    expect(forger(running)).toMatchObject({ state: "online", crashes: 0 });
  });
});
