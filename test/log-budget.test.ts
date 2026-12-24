/**
 * Tests of the bound on how much an instance logs: a budget of entries and characters for each
 * level in each window of 10 seconds, which its Worker host keeps in the device's own thread, and
 * the entries that say what it dropped.
 */
import { describe, expect, test } from "bun:test";
import { type LogEntry, type LogLevel, type StartOptions, slot } from "racku";
import { errorOf, useRacks, waitFor } from "./fixtures/app.ts";

const startRack = useRacks();

/** A rack of the fixture device, with what its logger got of the device's entries. */
async function chatter(options: StartOptions = {}, form: "sled" | "chassis" = "sled") {
  const entries: LogEntry[] = [];
  const logger = (entry: LogEntry) => {
    if (entry.device === "chatter") entries.push(entry);
  };
  const slots = { 1: slot("./devices/chatter.ts", { form }) };
  const { running } = await startRack({ slots }, { ...options, logger });
  /** What the device logged itself at a level, as the numbers that its messages start with. */
  const said = (level: LogLevel) =>
    entries
      .filter((entry) => entry.level === level && /^\d/.test(entry.message))
      .map((entry) => Number.parseInt(entry.message, 10));
  /** What the Worker host said of the entries that it dropped, with more than 9 s as 10. */
  const dropped = () =>
    entries
      .filter(({ message }) => /^dropp/.test(message))
      .map(({ level, message, data }) => [
        level,
        message.replace(/for (9\.\d|10\.0) s/, "for 10 s"),
        data,
      ]);
  const call = (member: "say" | "nested" | "loop" | "fails", input: unknown) =>
    running.call("chatter.chatter", member, input, { timeout: 60_000 });
  return { running, entries, said, dropped, call };
}

const numbers = (count: number) => Array.from({ length: count }, (_, i) => i);
const dropping = (level: LogLevel) => [
  "warn",
  `dropping ${level} entries for 10 s: the device logs more than the rack takes`,
  { level },
];

// @doc docs/guides/devices.md#the-context
// @doc docs/guides/faults.md#overload
// @doc docs/reference/api.md#devices
// @doc docs/reference/limits.md#supervision-and-history
// @doc docs/reference/reports.md#the-log
// @decision .agents/decisions/261223_192543-log-budget.md
describe("how much an instance logs", () => {
  test.each(["sled", "chassis"] as const)(
    "a %s device's entries of a level beyond 1,000 in 10 seconds are dropped, which the log says at once, and how many as the device powers off, while the other levels go on",
    async (form) => {
      const { running, said, dropped, call } = await chatter({}, form);
      await call("say", { level: "info", count: 1_050 });
      await call("say", { level: "error", count: 3 });
      await call("say", { level: "info", count: 5 });
      await waitFor(() => said("error").length === 3);
      expect(said("info")).toEqual(numbers(1_000));
      expect(said("error")).toEqual(numbers(3));
      expect(dropped()).toEqual([dropping("info")]);
      await running.stop();
      expect(dropped()).toEqual([
        dropping("info"),
        ["warn", "dropped 55 info entries", { level: "info", entries: 55 }],
      ]);
    },
  );

  test("a level's entries go out while their messages and data hold 250,000 characters together, and with the first one that doesn't fit, every later one is dropped", async () => {
    const { running, said, dropped, call } = await chatter();
    const thousand = { length: 500, data: 500 };
    await call("say", { level: "error", count: 250, ...thousand });
    await call("say", { level: "warn", count: 249, ...thousand });
    await call("say", { level: "warn", count: 1, length: 501, data: 500 });
    await call("say", { level: "warn", count: 1 });
    await running.stop();
    expect(said("error")).toEqual(numbers(250));
    expect(said("warn")).toEqual(numbers(249));
    expect(dropped()).toEqual([
      dropping("warn"),
      ["warn", "dropped 2 warn entries", { level: "warn", entries: 2 }],
    ]);
  });

  test.each(["sled", "chassis"] as const)(
    "logLimit raises both numbers: with 2,000, a %s device logs so many entries of a level, and 500,000 characters",
    async (form) => {
      const { running, said, dropped, call } = await chatter({ logLimit: 2_000 }, form);
      await call("say", { level: "info", count: 2_001 });
      await call("say", { level: "error", count: 500, length: 500, data: 500 });
      await call("say", { level: "error", count: 1 });
      await running.stop();
      expect(said("info")).toEqual(numbers(2_000));
      expect(said("error")).toEqual(numbers(500));
      expect(dropped()).toEqual([
        dropping("info"),
        dropping("error"),
        ["warn", "dropped 1 info entries", { level: "info", entries: 1 }],
        ["warn", "dropped 1 error entries", { level: "error", entries: 1 }],
      ]);
    },
  );

  // @doc docs/reference/api.md#start
  test("the start option logLimit is an integer of at least 1,000", async () => {
    for (const logLimit of [999, 1_000.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      const error = await errorOf(chatter({ logLimit }));
      expect([error.code, error.message]).toEqual([
        "RACK_MANIFEST",
        "start option logLimit must be an integer of at least 1000",
      ]);
    }
  });

  test("an entry whose data logs another one as it is written is counted with that one, and the log says once that they are dropped", async () => {
    const { running, entries, dropped, call } = await chatter();
    await call("say", { level: "info", count: 999 });
    await call("nested", "info");
    await call("say", { level: "error", count: 1_000 });
    await call("nested", "error");
    await running.stop();
    const names = entries.map(({ message }) => message);
    expect(names.filter((name) => name === "inner" || name === "outer")).toEqual(["inner"]);
    expect(dropped()).toEqual([
      dropping("info"),
      dropping("error"),
      ["warn", "dropped 1 info entries", { level: "info", entries: 1 }],
      ["warn", "dropped 2 error entries", { level: "error", entries: 2 }],
    ]);
  });

  test("the entries of the Worker host about the device's code count too, and a new instance has a budget of its own", async () => {
    const { running, entries, dropped, call } = await chatter();
    const failed = () => entries.filter(({ message }) => /failed: on purpose$/.test(message));
    await call("fails", 1_020);
    await waitFor(() => dropped().length > 0);
    expect(failed().length).toBe(1_000);
    await running.restart("chatter");
    expect(dropped()).toEqual([
      dropping("error"),
      ["warn", "dropped 20 error entries", { level: "error", entries: 20 }],
    ]);
    await call("fails", 1);
    await waitFor(() => failed().length === 1_001);
  });

  test("an instance that crashes doesn't say how many entries it dropped, and the next one has a budget of its own", async () => {
    const { running, said, dropped, call } = await chatter({ faultInjection: true });
    await call("say", { level: "info", count: 1_050 });
    await running.injectFault("chatter", "crash");
    await waitFor(() => {
      const [status] = running.status();
      return status?.crashes === 1 && status.state === "online";
    });
    await call("say", { level: "info", count: 3 });
    await running.stop();
    expect(said("info")).toEqual([...numbers(1_000), ...numbers(3)]);
    expect(dropped()).toEqual([dropping("info")]);
  });

  test("an entry that the Worker host logs once for a link goes out when its level's budget is used up", async () => {
    const { running, rec } = await startRack({
      slots: {
        1: slot("./devices/taker.ts", { name: "low" }),
        2: slot("./devices/taker.ts", { name: "high", config: { need: true } }),
      },
    });
    await running.call("low.taker", "warn", 1_010);
    await running.call("high.taker", "post", { on: "link", messages: [null] });
    const warnings = () =>
      rec.logs.filter(({ level, device }) => level === "warn" && device === "low");
    await waitFor(() => warnings().at(-1)?.message === "dropped a malformed message from high");
    expect(warnings()).toHaveLength(1_002);
  });

  test("after 10 seconds, the log says how many entries it lacks, and takes new ones, also from a loop that never gives its thread back", async () => {
    const quiet = await chatter();
    const busy = await chatter({ watchdog: 0 });
    const loop = busy.call("loop", 10_500);
    await quiet.call("say", { level: "debug", count: 1_001 });
    await waitFor(() => quiet.dropped().length === 2, 15_000);
    expect(quiet.dropped()).toEqual([
      dropping("debug"),
      ["warn", "dropped 1 debug entries", { level: "debug", entries: 1 }],
    ]);
    await quiet.call("say", { level: "debug", count: 2 });
    await waitFor(() => quiet.said("debug").length === 1_002);

    const sent = (await loop) as number;
    await busy.running.stop();
    const counts = busy
      .dropped()
      .flatMap(([, , data]) => (data as { entries?: number }).entries ?? []);
    expect(busy.dropped().length).toBe(4);
    expect(busy.said("info").length).toBe(2_000);
    expect(counts.reduce((sum, count) => sum + count, 2_000)).toBe(sent);
  }, 40_000);
});
