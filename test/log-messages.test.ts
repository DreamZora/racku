/**
 * Tests of the bound of a log entry's message, 16,384 characters: a device's message, which its
 * Worker host cuts in the device's thread, and the host's own entries; the rack's own entries,
 * which `#entry()` cuts; the text log and `--log json`, which cut the entries that `rack start`
 * and `rack dev` log without the rack; the bench's `logs`; and the cut itself, which holds its own
 * characters, not the text that it was cut from. Beside them, the rack's own lines and errors
 * that join a device's text, which the rack cuts to the same bound before it joins it. The device
 * of `test/fixtures/devices/long-text.ts` gives the rack texts of the lengths and characters that
 * a test names.
 *
 * @decision .agents/decisions/261212_044259-log-entry-bounds.md#tests
 * @decision .agents/decisions/261212_044259-log-entry-bounds.md#the-bound
 * @decision .agents/decisions/261212_044259-log-entry-bounds.md#where-messages-are-cut
 * @decision .agents/decisions/261212_044259-log-entry-bounds.md#how-a-cut-message-shows
 */
import { heapStats } from "bun:jsc";
import { afterEach, describe, expect, test } from "bun:test";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { type LogEntry, type RackHandle, type ReportedError, rack, slot } from "racku";
import { bench } from "racku/bench";
import { cutMessage, LOG_MESSAGE_MAX } from "../src/errors.ts";
import { formatLogEntry, formatLogJson } from "../src/log.ts";
import { planRack } from "../src/rack.ts";
import { errorOf, FIXTURES, type TempApp, tempApp, useRacks, waitFor } from "./fixtures/app.ts";
import { CONNECTORS, HOST, tool } from "./fixtures/tools.ts";

const startRack = useRacks();

const apps: TempApp[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.remove()));
});

/** An app with the fixture devices, whose files a test may change. */
async function app(): Promise<TempApp> {
  const created = await tempApp(["connectors.ts", "devices"], FIXTURES);
  apps.push(created);
  return created;
}

const MiB = 1024 * 1024;
const RACK = { slots: { 1: slot("./devices/long-text.ts", { name: "talker" }) } };

/** What the fixture device's `log` takes. */
interface Spoken {
  length: number;
  chars: "ascii" | "controls" | "pair";
  data?: "beyond";
}

/**
 * A rack of the fixture device, `talker`, with what its logger and a listener of `subscribe()`
 * got, and the lines of the text log and of `--log json` that the logger's entries make.
 */
async function talker() {
  const entries: LogEntry[] = [];
  const lines: string[] = [];
  const json: string[] = [];
  const { running } = await startRack(RACK, {
    logger: (entry) => {
      entries.push(entry);
      lines.push(formatLogEntry(entry));
      json.push(formatLogJson(entry));
    },
  });
  const heard: LogEntry[] = [];
  running.subscribe((event) => {
    if (event.type === "log") heard.push(event);
  });
  return { running, entries, heard, lines, json };
}

/** Has the device log a message, and returns the index of its entry, once the logger got it. */
async function speak(
  running: RackHandle,
  entries: readonly LogEntry[],
  spoken: Spoken,
): Promise<number> {
  const before = entries.length;
  expect(await running.call("talker.text", "log", spoken)).toBeNull();
  return waitFor(() => {
    const at = entries.findIndex((entry, index) => index >= before && entry.device === "talker");
    return at < 0 ? undefined : at;
  });
}

/** The record of `events()` of the device's last entry. */
function lastRecord(running: RackHandle) {
  const record = running
    .events()
    .findLast((event) => event.type === "log" && event.device === "talker");
  if (record?.type !== "log") throw new Error("the feed holds no entry of the device");
  return record;
}

// @doc docs/reference/reports.md#the-log
// @doc docs/reference/reports.md#events
// @doc docs/reference/cli.md#flags-of-rack-start-and-rack-dev
// @doc docs/reference/limits.md#supervision-and-history
// @doc docs/reference/api.md#logs
// @doc docs/reference/api.md#devices
// @doc docs/guides/devices.md#the-context
describe("a device's log message", () => {
  test.each([
    ["ASCII of 64 MiB", { length: 64 * MiB, chars: "ascii" }, `${"x".repeat(16_383)}…`],
    ["ASCII of 16,385 characters", { length: 16_385, chars: "ascii" }, `${"x".repeat(16_383)}…`],
    [
      "control characters of 1 MiB",
      { length: MiB, chars: "controls" },
      `${"\u0001".repeat(16_383)}…`,
    ],
    // Its 16,383rd character is the first half of a pair of surrogates, which the cut keeps whole.
    [
      "a message whose 16,383rd character is the first half of a pair",
      { length: 20_000, chars: "pair" },
      `${"x".repeat(16_382)}…`,
    ],
  ] as [string, Spoken, string][])(
    "%s arrives as its start, with … last and no cut, and the device serves on",
    async (_, spoken, start) => {
      const { running, entries, heard, lines, json } = await talker();
      const at = await speak(running, entries, spoken);
      const entry = entries[at] as LogEntry;
      // Compared as booleans: a failed toBe() of texts of 16,384 characters prints them whole.
      expect(entry.message.length).toBe(start.length);
      expect(entry.message === start).toBe(true);
      expect("cut" in entry).toBe(false);
      expect("data" in entry).toBe(false);
      const event = await waitFor(() => heard.find((e) => e.device === "talker"));
      expect(event.message === start).toBe(true);
      expect("cut" in event).toBe(false);
      // The text log escapes each control character, in six characters; --log json writes it.
      const line = lines[at] as string;
      expect(line === `[talker] info ${JSON.stringify(start).slice(1, -1)}`).toBe(true);
      expect(JSON.parse(json[at] as string).message === start).toBe(true);
      expect("cut" in JSON.parse(json[at] as string)).toBe(false);
      // The feed's record holds as much as a record holds of a long message, cut.
      const record = lastRecord(running);
      expect(record.cut).toBe(true);
      expect(record.message.length).toBe(spoken.chars === "controls" ? 512 : 1_024);
      expect(start.startsWith(record.message.slice(0, -1))).toBe(true);
      expect(await running.call("talker.text", "ping", undefined)).toBe("pong");
    },
    30_000,
  );

  test("a message of 16,384 characters arrives whole", async () => {
    const { running, entries, heard, json } = await talker();
    const at = await speak(running, entries, { length: LOG_MESSAGE_MAX, chars: "ascii" });
    const whole = "x".repeat(16_384);
    expect((entries[at] as LogEntry).message === whole).toBe(true);
    const event = await waitFor(() => heard.find((e) => e.device === "talker"));
    expect(event.message === whole).toBe(true);
    expect(JSON.parse(json[at] as string).message === whole).toBe(true);
  });

  test("a message of 1 MiB with data beyond the bound is cut, and the entry carries cut: true without data", async () => {
    const { running, entries, heard, lines, json } = await talker();
    const at = await speak(running, entries, { length: MiB, chars: "ascii", data: "beyond" });
    const start = `${"x".repeat(16_383)}…`;
    const entry = entries[at] as LogEntry;
    expect(entry.message === start).toBe(true);
    expect(entry.cut).toBe(true);
    expect("data" in entry).toBe(false);
    const event = await waitFor(() => heard.find((e) => e.device === "talker"));
    expect([event.message === start, event.cut]).toEqual([true, true]);
    expect(lines[at] === `[talker] info ${start} (data cut)`).toBe(true);
    const written = JSON.parse(json[at] as string);
    expect([written.message === start, written.cut, "data" in written]).toEqual([
      true,
      true,
      false,
    ]);
  });
});

// @doc docs/guides/testing.md#members-of-a-bench
test("a bench of the device keeps the cut message in its logs", async () => {
  await using talking = await bench("./devices/long-text.ts", { baseDir: FIXTURES });
  expect(await talking.call("text", "log", { length: MiB, chars: "ascii" })).toBeNull();
  const entry = await waitFor(() => talking.logs.find((e) => e.device === "long-text"));
  expect(entry.message.length).toBe(16_384);
  expect(entry.message === `${"x".repeat(16_383)}…`).toBe(true);
});

// @doc docs/reference/reports.md#the-log
test("the Worker host's own entry of an event handler whose error has 1 MiB holds 16,384 characters", async () => {
  const entries: LogEntry[] = [];
  const { running } = await startRack(
    {
      slots: {
        1: slot("./devices/probe.ts"),
        3: slot("./devices/long-handler.ts", { name: "handler" }),
      },
    },
    { logger: (entry) => entries.push(entry) },
  );
  await running.call("probe.probe", "ping", { n: MiB });
  const entry = await waitFor(() =>
    entries.find((e) => e.device === "handler" && e.level === "error"),
  );
  const start = "event handler for probe.pinged failed: ";
  expect(entry.message.length).toBe(16_384);
  expect(entry.message === `${start}${"e".repeat(16_384 - start.length - 1)}…`).toBe(true);
  expect(entry.data).toEqual({ code: "RACK_DEVICE_FAULT" });
});

describe("the cut", () => {
  test("cuts a text past 16,384 characters to its first 16,383 and …, or 16,382 before a pair", () => {
    expect(LOG_MESSAGE_MAX).toBe(16_384);
    const whole = "x".repeat(16_384);
    expect(cutMessage(whole)).toBe(whole);
    expect(cutMessage(`${whole}y`) === `${"x".repeat(16_383)}…`).toBe(true);
    const paired = `${"x".repeat(16_382)}😀${"x".repeat(10)}`;
    expect(cutMessage(paired) === `${"x".repeat(16_382)}…`).toBe(true);
  });

  // Bun keeps a slice of a text as a view of it: twenty cuts that held their sources held 320 MiB.
  // The cut runs often first, so that an optimizing compiler has taken it up, as in a busy rack:
  // one that flattened its cut by a read whose value it didn't use held its sources then.
  test("gives texts of their own: twenty cuts of texts of 16 MiB, kept, leave less than 160 MiB of the heap's extra memory", () => {
    const long = "y".repeat(20_000);
    for (let index = 0; index < 100_000; index++) {
      cutMessage(index % 100 === 0 ? long : `short ${index % 100}`);
    }
    Bun.gc(true);
    const before = heapStats().extraMemorySize;
    const kept: string[] = [];
    for (let index = 0; index < 20; index++) {
      const source = String.fromCharCode(97 + index).repeat(16 * MiB);
      // A text that a structured clone delivers is flat, as this one becomes once read.
      source.charCodeAt(0);
      kept.push(cutMessage(source));
    }
    Bun.gc(true);
    const after = heapStats().extraMemorySize;
    expect(kept.every((cut) => cut.length === 16_384)).toBe(true);
    expect(after - before).toBeLessThan(160 * MiB);
  }, 30_000);
});

describe("the lines", () => {
  // @doc docs/reference/cli.md#flags-of-rack-start-and-rack-dev
  test("the text log and --log json write the first 16,383 characters and … of a message of 20,000, as for an entry that rack dev logs without the rack", () => {
    const entry: LogEntry = { time: 1, level: "error", message: "r".repeat(20_000) };
    const start = `${"r".repeat(16_383)}…`;
    expect(formatLogEntry(entry) === `[rack] error ${start}`).toBe(true);
    expect(JSON.parse(formatLogJson(entry)).message === start).toBe(true);
  });
});

/** A device file whose top level throws an error whose message has 1 MiB of `fill`. */
const loud = (fill: string) => `throw new Error(${JSON.stringify(fill)}.repeat(1024 * 1024));\n`;

// @doc docs/reference/reports.md#errors-in-reports
// @doc docs/reference/reports.md#the-log
// @doc docs/reference/errors.md#rackerror
// @doc docs/reference/api.md#errors
// @doc docs/reference/api.md#the-rack-handle
// @doc docs/reference/limits.md#supervision-and-history
// @doc docs/guides/updates.md#history
// @doc docs/guides/managing.md#rack-ctl
describe("the rack's own lines and errors that join a device's text", () => {
  /** What the error-data device's activate throws with `message: "1MiB"`. */
  const thrown = `activate: ${"m".repeat(MiB)}`;

  /**
   * A rack of the error-data device, `data`, whose next activate throws a message of 1 MiB, with
   * `code`, once the file that arms it is written, with the entries that its logger got.
   */
  async function armed(code?: string) {
    const created = await app();
    const config = {
      failAt: "activate",
      message: "1MiB",
      armed: join(created.dir, "armed"),
      ...(code === undefined ? {} : { code }),
    };
    const entries: LogEntry[] = [];
    const { running } = await startRack(
      { slots: { 1: slot("./devices/error-data.ts", { name: "data", config }) } },
      { baseDir: created.dir, logger: (entry) => entries.push(entry) },
    );
    await created.write("armed", "armed");
    return { running, entries, created };
  }

  /** The entry whose message starts with `start`, once the logger got it. */
  const lineOf = (entries: readonly LogEntry[], start: string) =>
    waitFor(() => entries.find((entry) => entry.message.startsWith(start)));

  test("a swap whose activate throws RACK_HOOK_FAILED with 1 MiB logs its line cut, while its rejection holds the whole message", async () => {
    const { running, entries } = await armed();
    const failed = await errorOf(running.swap("data"));
    expect(failed.code).toBe("RACK_HOOK_FAILED");
    // Compared as booleans: a failed toBe() of texts of a mebibyte prints them whole.
    expect(failed.message === thrown).toBe(true);
    const line = await lineOf(entries, "swap of data failed: ");
    expect(line.message.length).toBe(16_384);
    expect(line.message === `swap of data failed: ${thrown.slice(0, 16_362)}…`).toBe(true);
    const error = running.history()[0]?.error as ReportedError;
    expect([error.code, error.cut]).toEqual(["RACK_HOOK_FAILED", true]);
    expect(thrown.startsWith(error.message.slice(0, -1))).toBe(true);
  });

  // @doc docs/guides/devices.md#data-and-errors
  test("a swap whose activate throws MY_CODE with 1 MiB rejects with RACK_HOOK_FAILED that holds 16,384 characters of it, and the whole message at data.cause.message", async () => {
    const { running, entries } = await armed("MY_CODE");
    const failed = await errorOf(running.swap("data"));
    expect(failed.code).toBe("RACK_HOOK_FAILED");
    expect(failed.message === `data: activate failed: ${thrown.slice(0, 16_383)}…`).toBe(true);
    const { hook, cause } = failed.data as {
      hook: string;
      cause: { code: string; message: string };
    };
    expect([hook, cause.code, cause.message === thrown]).toEqual(["activate", "MY_CODE", true]);
    const line = await lineOf(entries, "swap of data failed: ");
    expect(line.message.length).toBe(16_384);
    expect(line.message.endsWith("…")).toBe(true);
  });

  test("a swap to a file whose top level throws with 1 MiB rejects with 16,384 characters of it, and so does a plug, with the whole message at data.cause.message", async () => {
    const created = await app();
    await created.write("devices/loud.ts", loud("l"));
    const entries: LogEntry[] = [];
    const { running } = await startRack(
      { slots: { 1: slot("./devices/error-data.ts", { name: "data" }) } },
      { baseDir: created.dir, logger: (entry) => entries.push(entry) },
    );
    const cut = `${"l".repeat(16_383)}…`;
    const swapped = await errorOf(running.swap("data", "./devices/loud.ts"));
    expect(swapped.code).toBe("RACK_SWAP_REJECTED");
    expect(swapped.message.endsWith(`loud.ts: ${cut}`)).toBe(true);
    expect(swapped.message.length).toBeLessThan(16_384 + created.dir.length + 64);
    const line = await lineOf(entries, "swap of data failed: ");
    expect(line.message.length).toBe(16_384);
    expect(line.message.endsWith("…")).toBe(true);

    const plugged = await errorOf(running.plug(5, slot("./devices/loud.ts")));
    expect(plugged.code).toBe("RACK_SWAP_REJECTED");
    expect(plugged.message.endsWith(`loud.ts: ${cut}`)).toBe(true);
    const cause = (plugged.data as { cause: { message: string } }).cause;
    expect(cause.message === "l".repeat(MiB)).toBe(true);
  });

  // The bench reads what its device declares as the rack does, so a failure to describe rejects
  // with the rack's wrap, which keeps no data.
  test("a bench of a file whose top level throws with 1 MiB rejects with 16,384 characters of it, and keeps no whole copy", async () => {
    const created = await app();
    await created.write("devices/loud.ts", loud("l"));
    const failed = await errorOf(bench("./devices/loud.ts", { baseDir: created.dir }));
    expect(failed.code).toBe("RACK_MANIFEST");
    expect(failed.message.endsWith(`loud.ts: ${"l".repeat(16_383)}…`)).toBe(true);
    expect(failed.message.length).toBeLessThan(16_384 + created.dir.length + 64);
    expect(failed.data).toBeUndefined();
  });

  test("an old instance that doesn't activate again after a failed hot swap logs 16,384 characters, and fails a call in flight with at most 16,384 characters of the device's message", async () => {
    const created = await app();
    const failing = join(created.dir, "failing");
    const entries: LogEntry[] = [];
    const config = { failActivate: failing };
    const { running } = await startRack(
      { slots: { 1: slot("./devices/long-text.ts", { name: "long", config }) } },
      { baseDir: created.dir, logger: (entry) => entries.push(entry) },
    );
    const inFlight = errorOf(running.call("long.text", "wait", undefined));
    // While the file exists, the new instance's activate throws, and so does the old one's.
    await created.write("failing", "failing");
    const failed = await errorOf(running.swap("long"));
    await rm(failing);
    expect(failed.code).toBe("RACK_HOOK_FAILED");
    const lost = `long: the old instance did not activate again: long: activate failed: ${"a".repeat(16_360)}…`;
    const call = await inFlight;
    expect(call.code).toBe("RACK_DEVICE_FAULT");
    expect(call.message === lost).toBe(true);
    const line = await lineOf(entries, "long: the old instance did not activate again: ");
    expect([line.level, line.message.length]).toEqual(["error", 16_384]);
    expect(line.message === `${lost.slice(0, 16_383)}…`).toBe(true);
  });

  test("a crash whose uncaught error holds 1 MiB logs at most 16,384 characters, and fails a call in flight with at most 16,384 characters of its text", async () => {
    const entries: LogEntry[] = [];
    const { running } = await startRack(RACK, { logger: (entry) => entries.push(entry) });
    const failed = await errorOf(running.call("talker.text", "crash", MiB));
    expect(failed.code).toBe("RACK_DEVICE_FAULT");
    const start = /^talker: instance exited with code \d+: /.exec(failed.message)?.[0];
    expect(start).toBeDefined();
    expect(failed.message.length - (start ?? "").length).toBeLessThanOrEqual(16_384);
    expect(failed.message.endsWith("…")).toBe(true);
    const line = await lineOf(entries, "talker crashed: ");
    expect(line.message.length).toBeLessThanOrEqual(16_384);
    expect(line.message.endsWith("…")).toBe(true);
  });

  test("a watchdog whose name has 20,000 characters is listed whole, and its bite holds the name cut in its line and in the error of a call in flight", async () => {
    const name = "w".repeat(20_000);
    const entries: LogEntry[] = [];
    const { running } = await startRack(
      {
        slots: { 1: slot("./devices/long-text.ts", { name: "dog", config: { watchdog: 20_000 } }) },
      },
      { logger: (entry) => entries.push(entry) },
    );
    const watchdogs = running.status()[0]?.watchdogs ?? [];
    expect(watchdogs.some((watchdog) => watchdog.name === name)).toBe(true);
    const inFlight = errorOf(running.call("dog.text", "wait", undefined));
    await running.call("dog.text", "starve", undefined);
    const failed = await inFlight;
    expect(failed.code).toBe("RACK_DEVICE_FAULT");
    const message = `dog: watchdog "${"w".repeat(16_383)}…" was not fed for 1000 ms`;
    expect(failed.message === message).toBe(true);
    const line = await lineOf(entries, 'dog: watchdog "');
    expect(line.message.length).toBe(16_384);
    expect(line.message === `${message.slice(0, 16_383)}…`).toBe(true);
  }, 15_000);

  test("a watchdog that bites while the rack starts rejects start() with its name cut in its message, and whole in its data", async () => {
    const failed = await errorOf(
      startRack({
        slots: {
          1: slot("./devices/long-text.ts", {
            name: "dog",
            config: { watchdog: 20_000, starved: true },
          }),
          // Powers on for longer than the watchdog below it waits.
          3: slot("./devices/long-text.ts", { name: "slow", config: { powerOnMs: 3_000 } }),
        },
      }),
    );
    expect(failed.code).toBe("RACK_DEVICE_FAULT");
    const message = `dog: watchdog "${"w".repeat(16_383)}…" was not fed for 1000 ms`;
    expect(failed.message === message).toBe(true);
    const { watchdog, timeout } = failed.data as { watchdog: string; timeout: number };
    expect([watchdog === "w".repeat(20_000), timeout]).toEqual([true, 1_000]);
  }, 20_000);

  // @doc docs/guides/hotplug.md#watching-hot-plug-devices
  test("hot-plug files whose load or powerOn fails with 1 MiB are left out with reasons and lines of 16,384 characters, at the start and at a reload", async () => {
    const created = await tempApp();
    apps.push(created);
    await created.write("connectors.ts", CONNECTORS);
    await created.write("devices/host.ts", HOST);
    await created.write("plugins/upper.ts", tool("upper", "text.toUpperCase()"));
    const power = (fill: string) => `import { device, RackError } from "racku";
import { Tool } from "../connectors.ts";

export default device({
  model: "power",
  provides: { tool: Tool },
  powerOn() {
    throw new RackError("RACK_HOOK_FAILED", ${JSON.stringify(fill)}.repeat(1024 * 1024));
  },
});
`;
    await created.write("plugins/loud.ts", loud("l"));
    await created.write("plugins/power.ts", power("p"));
    const spec = { devices: ["./devices"], hotplug: ["./plugins"], roots: ["host"] };
    // rack plan prints each reason as the rack keeps it; power.ts fails only as it runs.
    const plan = await planRack(rack("test", spec), { baseDir: created.dir }, false);
    expect(plan.leftOut.map(({ path, reason }) => [path, reason.length])).toEqual([
      [join("plugins", "loud.ts"), 16_384],
    ]);
    expect(plan.leftOut[0]?.reason.endsWith(`${"l".repeat(32)}…`)).toBe(true);
    const entries: LogEntry[] = [];
    const { running } = await startRack(spec, {
      baseDir: created.dir,
      logger: (entry) => entries.push(entry),
    });
    const leftOut = (file: string) =>
      entries.filter((entry) => entry.message.startsWith(`${join("plugins", file)} left out: `));
    for (const file of ["loud.ts", "power.ts"]) {
      expect(leftOut(file).map((entry) => entry.message.length)).toEqual([16_384]);
      expect(leftOut(file)[0]?.message.endsWith("…")).toBe(true);
    }
    expect(leftOut("power.ts")[0]?.message.endsWith(`${"p".repeat(32)}…`)).toBe(true);
    // Changed, and failing again, each is left out again with a new reason.
    await created.write("plugins/loud.ts", loud("L"));
    await created.write("plugins/power.ts", power("P"));
    await running.reload();
    for (const file of ["loud.ts", "power.ts"]) {
      expect(leftOut(file).map((entry) => entry.message.length)).toEqual([16_384, 16_384]);
    }
    expect(leftOut("loud.ts")[1]?.message.endsWith(`${"L".repeat(32)}…`)).toBe(true);
    expect(leftOut("power.ts")[1]?.message.endsWith(`${"P".repeat(32)}…`)).toBe(true);
  }, 30_000);

  // @doc docs/reference/limits.md#hot-plug-devices
  // @doc docs/guides/hotplug.md#watching-hot-plug-devices
  test("a hot-plug file whose reason changes only past the cut is logged again only when the file changes", async () => {
    const created = await tempApp();
    apps.push(created);
    await created.write("connectors.ts", CONNECTORS);
    await created.write("devices/host.ts", HOST);
    // Each powerOn logs a run of its own, and throws a reason that ends in it, past the cut.
    const power = (fill: string) => `import { device, RackError } from "racku";
import { Tool } from "../connectors.ts";

export default device({
  model: "power",
  provides: { tool: Tool },
  powerOn(ctx) {
    const run = crypto.randomUUID();
    ctx.log.info("powering on", { run });
    throw new RackError("RACK_HOOK_FAILED", ${JSON.stringify(fill)}.repeat(1024 * 1024) + run);
  },
});
`;
    await created.write("plugins/power.ts", power("p"));
    const spec = { devices: ["./devices"], hotplug: ["./plugins"], roots: ["host"] };
    const entries: LogEntry[] = [];
    const { running } = await startRack(spec, {
      baseDir: created.dir,
      logger: (entry) => entries.push(entry),
    });
    const leftOut = () =>
      entries.filter((entry) =>
        entry.message.startsWith(`${join("plugins", "power.ts")} left out: `),
      );
    const runs = () =>
      new Set(
        entries
          .filter((entry) => entry.message === "powering on")
          .map((entry) => (entry.data as { run: string }).run),
      );
    expect(leftOut()).toHaveLength(1);
    // Unchanged, the file fails again, with a reason that differs from the first past the cut.
    await running.reload();
    await waitFor(() => runs().size === 2);
    expect(leftOut()).toHaveLength(1);
    // Changed, it is logged again.
    await created.write("plugins/power.ts", power("q"));
    await running.reload();
    expect(leftOut().map((entry) => entry.message.endsWith(`${"q".repeat(32)}…`))).toEqual([
      false,
      true,
    ]);
  }, 30_000);
});

// The instance cuts the crash's text from the message of the Worker's error event. The HTML
// standard fires a plain Event, without a message, at a Worker whose script fails to load, where
// Bun 1.4.4 fires an ErrorEvent, so the test dispatches one at the device's Worker; a throw where
// the instance takes it would end the rack's process.
test("an error event without a message, as the HTML standard fires at a Worker whose script fails to load, adds nothing to the crash's text, and the rack serves on", async () => {
  const workers: Worker[] = [];
  const Original = globalThis.Worker;
  globalThis.Worker = class extends Original {
    constructor(...args: ConstructorParameters<typeof Worker>) {
      super(...args);
      workers.push(this);
    }
  };
  const entries: LogEntry[] = [];
  let running: RackHandle;
  try {
    ({ running } = await startRack(RACK, { logger: (entry) => entries.push(entry) }));
  } finally {
    globalThis.Worker = Original;
  }
  const worker = workers.at(-1) as Worker;
  expect(worker.dispatchEvent(new Event("error"))).toBe(true);
  worker.terminate();
  const line = await waitFor(() => entries.find((e) => e.message.startsWith("talker crashed: ")));
  expect(line.message).toMatch(/^talker crashed: exited with code \d+$/);
  // The rack resets the device, which serves on.
  await waitFor(() => {
    const status = running.status()[0];
    return status?.crashes === 1 && status.state === "online";
  });
  expect(await running.call("talker.text", "ping", undefined)).toBe("pong");
});
