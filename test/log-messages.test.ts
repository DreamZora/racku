/**
 * Tests of the bound of a log entry's message, 16,384 characters: a device's message, which its
 * Worker host cuts in the device's thread, and the host's own entries; the rack's own entries,
 * which `#entry()` cuts; the text log and `--log json`, which cut the entries that `rack start`
 * and `rack dev` log without the rack; the bench's `logs`; and the cut itself, which holds its own
 * characters, not the text that it was cut from. The device of `test/fixtures/devices/long-text.ts`
 * logs messages of the lengths and characters that a test names.
 *
 * @decision .agents/decisions/261212_044259-log-entry-bounds.md#tests
 * @decision .agents/decisions/261212_044259-log-entry-bounds.md#the-bound
 * @decision .agents/decisions/261212_044259-log-entry-bounds.md#where-messages-are-cut
 * @decision .agents/decisions/261212_044259-log-entry-bounds.md#how-a-cut-message-shows
 */
import { heapStats } from "bun:jsc";
import { describe, expect, test } from "bun:test";
import { type LogEntry, type RackHandle, slot } from "racku";
import { bench } from "racku/bench";
import { cutMessage, LOG_MESSAGE_MAX } from "../src/errors.ts";
import { formatLogEntry, formatLogJson } from "../src/log.ts";
import { FIXTURES, useRacks, waitFor } from "./fixtures/app.ts";

const startRack = useRacks();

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
