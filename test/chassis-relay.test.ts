/**
 * Tests of what the chassis relays do with the messages that they send over the channel between
 * them, `src/chassis/relay.ts`: the outcome of a message that can't cross a process by its kind
 * and channel, the drop of a malformed one, a log notice that crosses with its data as the Worker
 * host writes it, and is dropped as malformed when it can't cross, or when its message passes the
 * bound of a log entry's message, a notice at that bound that crosses Bun's IPC whole, the
 * outcomes of strings too long to cross and the cut of an error's message, strings just below the
 * bounds that cross Bun's IPC whole, the outcomes of a message whose objects and keys reach the
 * bound of their count, and an array just below it that crosses Bun's IPC whole, the names of a
 * refusal's own error, which it cuts, the errors of `send()` that Bun throws, the counts of a
 * link's events with which a relay reports a dropped event as taken, and the relays' warnings,
 * whose names and messages they cut, and whose data the main thread's check of a log notice
 * takes.
 *
 * @decision .agents/decisions/261210_082430-chassis-form.md#values-that-cross
 * @decision .agents/decisions/261211_025602-chassis-details.md#values-that-cant-cross
 * @decision .agents/decisions/261211_025602-chassis-details.md#what-the-relays-check
 * @decision .agents/decisions/261211_025602-chassis-details.md#the-log
 * @decision .agents/decisions/261211_025602-chassis-details.md#tests
 * @decision .agents/decisions/261211_073412-device-log-data.md#what-the-main-thread-takes
 * @decision .agents/decisions/261212_043208-chassis-log-data.md#tests
 * @decision .agents/decisions/261212_044259-log-entry-bounds.md#tests
 * @decision .agents/decisions/261212_081412-strings-across-a-process.md#tests
 * @decision .agents/decisions/261215_024251-keys-across-a-process.md#tests
 */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import {
  droppedEvent,
  forgedControl,
  type Lane,
  LinkRelay,
  malformedDeviceData,
  malformedFrom,
  malformedRackControl,
  malformedRackData,
  malformedTo,
  type Outcome,
  outbound,
  refusal,
  relayEntry,
  sendFailure,
} from "../src/chassis/relay.ts";
import {
  CROSSING_BOUNDS,
  type CrossingBounds,
  crossing,
  inputError,
  NAME_MAX,
  outputError,
  replyError,
  requestError,
} from "../src/chassis/wire.ts";
import { LOG_DATA_MAX, type WireError, writeLogData } from "../src/errors.ts";
import { isControlNotice, type Taken } from "../src/protocol.ts";

/** The smallest WebAssembly module: its magic number and version. */
const EMPTY_WASM = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]);

const sab = () => new SharedArrayBuffer(8);

const toProvider: Lane = { to: "provider", where: ["kv"] };
const toConsumerOnLink: Lane = { to: "consumer", where: ["memkv", "kv"], link: true };
const toConsumerOnData: Lane = { to: "consumer", where: ["memkv"], link: false };
const toDevice: Lane = { to: "device", where: ["store"] };
const toRack: Lane = {
  to: "rack",
  requested: (id) => (id === 4 ? "snapshot" : undefined),
};

describe("outbound()", () => {
  test("sends a message that can cross as it is, with the buffers to move", () => {
    const buffer = new ArrayBuffer(4);
    const message = { t: "call", id: 1, member: "put", input: { buffer }, deadline: 1, idle: 1 };
    expect(outbound(message, toProvider)).toEqual({
      act: "send",
      message,
      x: [buffer],
      back: [],
    });
    const malformed = { t: "nonsense", value: null };
    const outcome = outbound(malformed, toConsumerOnLink);
    expect(outcome.act === "send" && outcome.message).toBe(malformed);
  });

  test("refuses a call whose input can't cross with RACK_INVALID_INPUT, back to its caller", () => {
    for (const input of [sab(), new Blob(["x"]), new File(["x"], "x.txt"), { deep: [sab()] }]) {
      const call = { t: "call", id: 7, member: "put", input, deadline: 1, idle: 1, port: "kv" };
      expect(outbound(call, toProvider)).toEqual({
        act: "back",
        back: [{ t: "result", id: 7, ok: false, error: inputError(["kv"]) }],
      });
    }
  });

  test("cancels the input stream of a call that it refuses, at the caller", () => {
    const call = { t: "call", id: 8, member: "put", input: { meta: sab() }, stream: ["body", 3] };
    expect(outbound(call, toProvider)).toEqual({
      act: "back",
      back: [
        { t: "result", id: 8, ok: false, error: inputError(["kv"]) },
        { t: "stream", k: "cancel", s: 3, error: inputError(["kv"]) },
      ],
    });
  });

  test("sends RACK_INVALID_OUTPUT in place of a result that can't cross, and cancels its stream", () => {
    expect(outbound({ t: "result", id: 2, ok: true, value: sab() }, toConsumerOnLink)).toEqual({
      act: "send",
      message: { t: "result", id: 2, ok: false, error: outputError(["memkv", "kv"]) },
      x: [],
      back: [],
    });
    const streamed = { t: "result", id: 3, ok: true, value: { file: sab() }, stream: [null, 5] };
    expect(outbound(streamed, toConsumerOnData)).toEqual({
      act: "send",
      message: { t: "result", id: 3, ok: false, error: outputError(["memkv"]) },
      x: [],
      back: [{ t: "stream", k: "cancel", s: 5, error: outputError(["memkv"]) }],
    });
  });

  test("drops the data of an error that can't cross, and keeps its code and message", () => {
    const error = { code: "E_MINE", message: "failed", data: { shared: sab() } };
    const bare = { code: "E_MINE", message: "failed" };
    const sendOnly = (message: unknown): Outcome => ({ act: "send", message, x: [], back: [] });
    expect(outbound({ t: "result", id: 4, ok: false, error }, toConsumerOnLink)).toEqual(
      sendOnly({ t: "result", id: 4, ok: false, error: bare }),
    );
    for (const k of ["error", "cancel"]) {
      for (const lane of [toProvider, toConsumerOnLink, toConsumerOnData]) {
        expect(outbound({ t: "stream", k, s: 6, error }, lane)).toEqual(
          sendOnly({ t: "stream", k, s: 6, error: bare }),
        );
      }
    }
    expect(outbound({ id: 9, ok: false, error }, toRack)).toEqual(
      sendOnly({ id: 9, ok: false, error: bare }),
    );
    expect(outbound({ op: "answer", id: 1, ok: false, error }, toDevice)).toEqual(
      sendOnly({ op: "answer", id: 1, ok: false, error: bare }),
    );
  });

  test("drops an event that can't cross on a link, which the relay reports as taken", () => {
    const event = { t: "event", event: "changed", payload: { buffer: sab() } };
    expect(outbound(event, toConsumerOnLink)).toEqual({ act: "event", event: "changed" });
    // A data channel carries no events.
    expect(outbound(event, toConsumerOnData)).toEqual({ act: "malformed" });
  });

  test("answers a request of the rack that can't cross with RACK_INVALID_CONFIG", () => {
    const boot = { id: 1, op: "boot", config: { shared: sab() }, name: "store" };
    expect(outbound(boot, toDevice)).toEqual({
      act: "back",
      back: [{ id: 1, ok: false, error: requestError(["store"], "boot") }],
    });
    const restore = { id: 2, op: "hook", hook: "restore", state: new Blob(["state"]) };
    expect(outbound(restore, toDevice)).toEqual({
      act: "back",
      back: [{ id: 2, ok: false, error: requestError(["store"], "restore") }],
    });
  });

  test("sends RACK_HOOK_FAILED in place of a snapshot that can't cross", () => {
    expect(outbound({ id: 4, ok: true, value: { counts: new Int32Array(sab()) } }, toRack)).toEqual(
      {
        act: "send",
        message: { id: 4, ok: false, error: replyError("snapshot") },
        x: [],
        back: [],
      },
    );
    expect(outbound({ id: 5, ok: true, value: sab() }, toRack)).toEqual({
      act: "send",
      message: { id: 5, ok: false, error: replyError("a request") },
      x: [],
      back: [],
    });
  });

  // @decision .agents/decisions/261212_043208-chassis-log-data.md#the-rule-for-log-data
  test("sends a log notice as it is, with the data that writeLogData() writes of values that can't cross", () => {
    const kinds: [string, () => object][] = [
      ["a SharedArrayBuffer", sab],
      ["a Blob", () => new Blob(["x"])],
      ["a File", () => new File(["x"], "x.txt")],
      ["a WebAssembly.Module", () => new WebAssembly.Module(EMPTY_WASM)],
      [
        "a shared WebAssembly.Memory",
        () => new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true }),
      ],
    ];
    for (const [kind, make] of kinds) {
      // JSON writes each as {} alone, and by its fields with a field of its own.
      const written: [unknown, string][] = [
        [make(), "{}"],
        [{ v: make() }, '{"v":{}}'],
        [Object.assign(make(), { x: 1 }), '{"x":1}'],
      ];
      for (const [data, text] of written) {
        const notice = { op: "log", level: "info", message: kind, ...writeLogData(data) };
        expect(notice.data).toBe(text);
        expect(isControlNotice(notice)).toBe(true);
        const outcome = outbound(notice, toRack);
        expect(outcome).toEqual({ act: "send", message: notice, x: [], back: [] });
        expect(outcome.act === "send" && outcome.message).toBe(notice);
      }
    }
    const cut = { op: "log", level: "warn", message: "too much to write", cut: true };
    const outcome = outbound(cut, toRack);
    expect(outcome).toEqual({ act: "send", message: cut, x: [], back: [] });
    expect(outcome.act === "send" && outcome.message).toBe(cut);
  });

  // @decision .agents/decisions/261212_043208-chassis-log-data.md#a-log-notice-that-cant-cross
  test("drops as malformed a log notice whose data, cut, or other field holds a value that can't cross", () => {
    // Only code that took the device's control port posts such a notice.
    for (const make of [sab, () => new Blob(["x"])]) {
      for (const notice of [
        { op: "log", level: "warn", message: "forged", data: make() },
        { op: "log", level: "warn", message: "forged", data: { held: make() } },
        { op: "log", level: "warn", message: "forged", cut: make() },
        { op: "log", level: "warn", message: "forged", data: "{}", other: make() },
      ]) {
        expect({ notice, outcome: outbound(notice, toRack) }).toEqual({
          notice,
          outcome: { act: "malformed" },
        });
      }
    }
  });

  describe("a log notice whose message passes the bound of a log entry's message", () => {
    // Only code that took the device's control port, or a defect, posts one: the Worker host cuts
    // every message to the bound.
    // @decision .agents/decisions/261212_044259-log-entry-bounds.md#the-chassis-form
    test("is dropped as malformed from 16,385 characters, one-byte or two-byte, and one of 16,384 is sent as it is, the same object, which the check takes", () => {
      for (const fill of ["x", "Ā"]) {
        const past = { op: "log", level: "warn", message: fill.repeat(16_385), data: "{}" };
        expect(outbound(past, toRack)).toEqual({ act: "malformed" });
        const at = { op: "log", level: "info", message: fill.repeat(16_384), data: '{"a":1}' };
        const outcome = outbound(at, toRack);
        // Identity is compared as a boolean: toBe() of objects that hold thousands of characters
        // prints them whole when it fails.
        expect(outcome.act === "send" && outcome.message === at).toBe(true);
        expect(outcome.act === "send" && [outcome.x, outcome.back]).toEqual([[], []]);
        expect(isControlNotice(at)).toBe(true);
      }
    });

    // A boxed string isn't text, which isControlNotice() refuses, and the host's drop reads the
    // length of text only: a boxed string past the bound of a log entry's message crosses, and so
    // does one just below the boxed bound.
    // @decision .agents/decisions/261212_044259-log-entry-bounds.md#the-chassis-form
    test("is sent as it is when its message is a boxed string, for the bridge's check, which drops it, and dropped as malformed when the boxed string can't cross", () => {
      for (const length of [16_385, 2 ** 16 - 1]) {
        const boxed = { op: "log", level: "info", message: Object("x".repeat(length)) };
        const outcome = outbound(boxed, toRack);
        expect(outcome.act === "send" && outcome.message === boxed).toBe(true);
        expect(isControlNotice(boxed)).toBe(false);
      }
      // Boxed strings of 2^16 characters or more in all can't cross, so the walk drops one of 2^24
      // as malformed, as it drops any log notice that can't cross.
      // @decision .agents/decisions/261212_081412-strings-across-a-process.md#log-notices-and-the-relays-own-entries
      const longer = { op: "log", level: "info", message: Object("x".repeat(2 ** 24)) };
      expect(outbound(longer, toRack)).toEqual({ act: "malformed" });
    });

    // Toward the device or a link, a message of the kind isn't a log notice of the device's, and
    // goes on to its receiver's check.
    test("is a log notice only toward the rack", () => {
      const message = { op: "log", level: "info", message: "x".repeat(16_385) };
      for (const lane of [toProvider, toConsumerOnLink, toDevice]) {
        const outcome = outbound(message, lane);
        expect(outcome.act === "send" && outcome.message === message).toBe(true);
      }
    });
  });
});

describe("refusal()", () => {
  // A message that send() refuses, such as one that holds a WebAssembly.Module, which the walk
  // passes, gets the same outcome by its kind.
  test("gives a message that send() refused the outcome of its kind", () => {
    const module = new WebAssembly.Module(EMPTY_WASM);
    const call = { t: "call", id: 1, member: "load", input: { module } };
    expect(outbound(call, toProvider).act).toBe("send");
    expect(refusal(call, toProvider)).toEqual({
      act: "back",
      back: [{ t: "result", id: 1, ok: false, error: inputError(["kv"]) }],
    });
    expect(refusal({ t: "event", event: "e", payload: module }, toConsumerOnLink)).toEqual({
      act: "event",
      event: "e",
    });
    expect(refusal({ id: 3, op: "describe", config: module }, toDevice)).toEqual({
      act: "back",
      back: [{ id: 3, ok: false, error: requestError(["store"], "describe") }],
    });
  });

  // @decision .agents/decisions/261212_043208-chassis-log-data.md#a-log-notice-that-cant-cross
  test("gives a log notice the outcome of a malformed message, as it gives a watchdog's", () => {
    // A notice whose data holds a WebAssembly.Module passes the walk, and send() refuses it.
    const module = new WebAssembly.Module(EMPTY_WASM);
    const withModule = { op: "log", level: "warn", message: "held", data: { module } };
    expect(outbound(withModule, toRack).act).toBe("send");
    // The Worker host's own shapes, which send() would refuse only for what isn't their data.
    for (const notice of [
      withModule,
      { op: "log", level: "warn", message: "held", data: '{"order":42}' },
      { op: "log", level: "info", message: "held", cut: true },
      { op: "log", level: "error", message: "held" },
      { op: "watchdog", index: 0, armed: { name: "loop", timeout: 1_000 } },
    ]) {
      expect({ notice, outcome: refusal(notice, toRack) }).toEqual({
        notice,
        outcome: { act: "malformed" },
      });
    }
  });

  test("drops as malformed a message whose fields that its outcome reads fail", () => {
    const malformed: [unknown, Lane][] = [
      [null, toProvider],
      ["call", toProvider],
      [[{ t: "call", id: 1 }], toProvider],
      [{ t: "call", id: -1 }, toProvider],
      [{ t: "call", id: 1.5 }, toProvider],
      [{ t: "call", id: "1" }, toProvider],
      [{ t: "call", id: 1, stream: [null] }, toProvider],
      [{ t: "call", id: 1, stream: ["a", -1] }, toProvider],
      [{ t: "call", id: 1, stream: [1, 2] }, toProvider],
      [{ t: "result", id: 1, ok: true }, toProvider],
      [{ t: "result", id: Number.NaN, ok: true }, toConsumerOnLink],
      [{ t: "result", id: 1, ok: "yes" }, toConsumerOnLink],
      [{ t: "result", id: 1, ok: true, stream: "s" }, toConsumerOnLink],
      [{ t: "result", id: 1, ok: false, error: null }, toConsumerOnLink],
      [{ t: "result", id: 1, ok: false, error: { code: 1, message: "m" } }, toConsumerOnLink],
      [{ t: "result", id: 1, ok: false, error: { code: "E", message: {} } }, toConsumerOnLink],
      [{ t: "event", event: 1 }, toConsumerOnLink],
      [{ t: "call", id: 1 }, toConsumerOnLink],
      [{ t: "stream", k: "chunk", s: 1, data: sab() }, toConsumerOnLink],
      [{ t: "stream", k: "end", s: 1 }, toProvider],
      [{ t: "stream", k: "credit", s: 1, bytes: 1 }, toProvider],
      [{ t: "stream", k: "error", s: -1, error: { code: "E", message: "m" } }, toProvider],
      [{ t: "stream", k: "cancel", s: 1, error: "m" }, toProvider],
      [{ t: "hold", token: 1 }, toProvider],
      [{ t: "taken", count: 1 }, toProvider],
      [{ t: "sub", event: "e" }, toProvider],
      [{ t: "unsub", event: "e" }, toProvider],
      [{ t: "cancel", id: 1 }, toProvider],
      [{ t: "hold", token: 1 }, toConsumerOnLink],
      [{ id: 1.5, op: "boot" }, toDevice],
      [{ id: 1, op: 7 }, toDevice],
      [{ id: 1 }, toDevice],
      [{ op: "answer", id: 1, ok: true, value: 1 }, toDevice],
      [{ op: "answer", id: 1, ok: false, error: null }, toDevice],
      [{ id: "4", ok: true }, toRack],
      [{ id: 4, ok: "true" }, toRack],
      [{ id: 4, ok: false, error: { code: "E" } }, toRack],
      [{ op: undefined, id: 4, ok: true }, toRack],
      [{ op: "log", level: "loud", message: "m" }, toRack],
      [{ op: "log", level: "info", message: 1 }, toRack],
      [{ op: "watchdog", index: 0 }, toRack],
      [{ op: "ask", id: 1, ask: {} }, toRack],
      [{ op: "listeners", listeners: [] }, toRack],
      [{ op: "chassis", kind: "spawned", pid: 1 }, toRack],
    ];
    for (const [message, lane] of malformed) {
      expect({ message, outcome: refusal(message, lane) }).toEqual({
        message,
        outcome: { act: "malformed" },
      });
    }
  });
});

describe("strings too long to cross a process", () => {
  // Smaller bounds on strings, of a few thousand characters, passed through outbound() and
  // refusal(), so that no test holds a long string, with the relays' count, which these messages
  // stay far below. The cut of an error's message, 1,024 characters, crosses.
  const bounds: CrossingBounds = { ...CROSSING_BOUNDS, string: 4_096, boxed: 2_048 };
  const long = "x".repeat(bounds.string);
  const shorter = "x".repeat(bounds.string - 1);
  const note = "… (message cut: too long to cross a process)";
  /** `long` as a refusal cuts it: its first 980 characters and the note, 1,024 in all. */
  const cut = `${"x".repeat(980)}${note}`;
  /**
   * What makes a message one that can't cross: a string of the bound's length, and boxed strings of
   * the boxed bound's length in all.
   */
  const tooLong = (): unknown[] => [long, Object("x".repeat(bounds.boxed))];
  /** The same a character shorter, which crosses. */
  const fits = (): unknown[] => [shorter, Object("x".repeat(bounds.boxed - 1))];
  const out = (message: unknown, lane: Lane): Outcome => outbound(message, lane, bounds);
  const send = (message: unknown): Outcome => ({ act: "send", message, x: [], back: [] });

  /**
   * The messages whose error a refusal keeps, each with a lane that it travels: a failed result,
   * a stream's error and cancel, a failed reply and a failed answer, and a `down`, a `drop`, and a
   * `fail` request.
   */
  const withError = (error: unknown): [Record<string, unknown>, Lane][] => [
    [{ t: "result", id: 4, ok: false, error }, toConsumerOnLink],
    [{ t: "result", id: 4, ok: false, error }, toConsumerOnData],
    [{ t: "stream", k: "error", s: 6, error }, toProvider],
    [{ t: "stream", k: "error", s: 6, error }, toConsumerOnLink],
    [{ t: "stream", k: "cancel", s: 6, error }, toProvider],
    [{ t: "stream", k: "cancel", s: 6, error }, toConsumerOnData],
    [{ id: 9, ok: false, error }, toRack],
    [{ op: "answer", id: 1, ok: false, error }, toDevice],
    [{ id: 2, op: "down", need: "kv", link: 9, error }, toDevice],
    [{ id: 3, op: "drop", link: 9, error }, toDevice],
    [{ id: 4, op: "fail", need: "kv", link: 9, error }, toDevice],
  ];

  // @decision .agents/decisions/261212_081412-strings-across-a-process.md#outcomes-by-kind
  test("a call that holds one, in its input, its member, or another field, fails with RACK_INVALID_INPUT, back to its caller", () => {
    const calls = (value: unknown): Record<string, unknown>[] => [
      { t: "call", id: 7, member: "put", input: { key: value }, deadline: 1, idle: 1 },
      { t: "call", id: 7, member: value, input: 1, deadline: 1, idle: 1 },
      { t: "call", id: 7, member: "put", input: 1, deadline: 1, idle: 1, extra: [value] },
    ];
    const refused: Outcome = {
      act: "back",
      back: [{ t: "result", id: 7, ok: false, error: inputError(["kv"]) }],
    };
    for (const value of tooLong()) {
      for (const call of calls(value)) expect(out(call, toProvider)).toEqual(refused);
    }
    for (const value of fits()) {
      for (const call of calls(value)) expect(out(call, toProvider)).toEqual(send(call));
    }
    // Its input stream is cancelled at the caller.
    const streamed = { t: "call", id: 8, member: "put", input: long, stream: ["body", 3] };
    expect(out(streamed, toProvider)).toEqual({
      act: "back",
      back: [
        { t: "result", id: 8, ok: false, error: inputError(["kv"]) },
        { t: "stream", k: "cancel", s: 3, error: inputError(["kv"]) },
      ],
    });
  });

  // A DOMException's message and name are getters of its prototype, which its clone keeps, and it
  // has no own property.
  // @decision .agents/decisions/261212_081412-strings-across-a-process.md#the-bound-on-strings
  test("a call whose input holds a DOMException whose message or name has the bound's length fails with RACK_INVALID_INPUT, as the relay receives it", () => {
    const call = (text: string, where: "message" | "name") => {
      const reason =
        where === "message" ? new DOMException(text, "AbortError") : new DOMException("m", text);
      return structuredClone({ t: "call", id: 7, member: "put", input: { reason } });
    };
    for (const where of ["message", "name"] as const) {
      expect(out(call(long, where), toProvider)).toEqual({
        act: "back",
        back: [{ t: "result", id: 7, ok: false, error: inputError(["kv"]) }],
      });
      const fitting = call(shorter, where);
      expect(out(fitting, toProvider)).toEqual(send(fitting));
    }
  });

  // @decision .agents/decisions/261212_081412-strings-across-a-process.md#outcomes-by-kind
  test("a result that succeeded and holds one gives RACK_INVALID_OUTPUT in its place, and its output stream is cancelled", () => {
    const lanes: [Lane, string[]][] = [
      [toConsumerOnLink, ["memkv", "kv"]],
      [toConsumerOnData, ["memkv"]],
    ];
    for (const [lane, where] of lanes) {
      const failure = { t: "result", id: 2, ok: false, error: outputError(where) };
      for (const value of tooLong()) {
        expect(out({ t: "result", id: 2, ok: true, value: { v: value } }, lane)).toEqual(
          send(failure),
        );
        expect(out({ t: "result", id: 2, ok: true, value: 1, extra: value }, lane)).toEqual(
          send(failure),
        );
        const streamed = { t: "result", id: 2, ok: true, value, stream: [null, 5] };
        expect(out(streamed, lane)).toEqual({
          act: "send",
          message: failure,
          x: [],
          back: [{ t: "stream", k: "cancel", s: 5, error: outputError(where) }],
        });
      }
      for (const value of fits()) {
        const result = { t: "result", id: 2, ok: true, value: { v: value } };
        expect(out(result, lane)).toEqual(send(result));
      }
    }
  });

  // @decision .agents/decisions/261212_081412-strings-across-a-process.md#outcomes-by-kind
  test("an event whose name or payload holds one doesn't arrive, and is reported as taken", () => {
    for (const value of tooLong()) {
      const event = { t: "event", event: "changed", payload: [value] };
      expect(out(event, toConsumerOnLink)).toEqual({ act: "event", event: "changed" });
    }
    const named = { t: "event", event: long, payload: 1 };
    expect(out(named, toConsumerOnLink)).toEqual({ act: "event", event: long });
    // A data channel carries no events.
    expect(out(named, toConsumerOnData)).toEqual({ act: "malformed" });
    const fitting = { t: "event", event: shorter, payload: fits() };
    expect(out(fitting, toConsumerOnLink)).toEqual(send(fitting));
  });

  // @decision .agents/decisions/261212_081412-strings-across-a-process.md#outcomes-by-kind
  test("a request of the rack that holds one, in a configuration, a state, or another field, fails with RACK_INVALID_CONFIG, back to the rack", () => {
    const requests = (value: unknown): [Record<string, unknown>, string][] => [
      [{ id: 1, op: "boot", name: "store", config: { limit: value } }, "boot"],
      [{ id: 2, op: "describe", config: [value] }, "describe"],
      [{ id: 3, op: "hook", hook: "restore", state: value, from: "abc" }, "restore"],
      [{ id: 4, op: "link", need: "kv", link: 9, provider: value }, "link"],
      [{ id: 5, op: "down", need: value, link: 9, error: { code: "E", message: "m" } }, "down"],
      [{ id: 6, op: "fail", need: value, link: 9, error: { code: "E", message: "m" } }, "fail"],
    ];
    for (const value of tooLong()) {
      for (const [request, what] of requests(value)) {
        expect(out(request, toDevice)).toEqual({
          act: "back",
          back: [{ id: request.id, ok: false, error: requestError(["store"], what) }],
        });
      }
    }
    for (const value of fits()) {
      for (const [request] of requests(value))
        expect(out(request, toDevice)).toEqual(send(request));
    }
  });

  // @decision .agents/decisions/261212_081412-strings-across-a-process.md#outcomes-by-kind
  test("a reply that succeeded and holds one gives RACK_HOOK_FAILED in its place", () => {
    for (const value of tooLong()) {
      const snapshot = { id: 4, ok: true, value: { counts: value } };
      expect(out(snapshot, toRack)).toEqual(
        send({ id: 4, ok: false, error: replyError("snapshot") }),
      );
      // FRU data, or any other value.
      const fru = { id: 5, ok: true, value: { model: value, height: 1 } };
      expect(out(fru, toRack)).toEqual(send({ id: 5, ok: false, error: replyError("a request") }));
    }
    for (const value of fits()) {
      const snapshot = { id: 4, ok: true, value: { counts: value } };
      expect(out(snapshot, toRack)).toEqual(send(snapshot));
    }
  });

  // @decision .agents/decisions/261212_081412-strings-across-a-process.md#outcomes-by-kind
  test("an error's data that holds one is dropped, and its code and message cross", () => {
    for (const value of tooLong()) {
      const error = { code: "E_MINE", message: "failed", data: { value } };
      for (const [message, lane] of withError(error).filter(([each]) => each.op === undefined)) {
        expect(out(message, lane)).toEqual(
          send({ ...message, error: { code: "E_MINE", message: "failed" } }),
        );
      }
      const answer = { op: "answer", id: 1, ok: false, error };
      expect(out(answer, toDevice)).toEqual(
        send({ ...answer, error: { code: "E_MINE", message: "failed" } }),
      );
      // A down or a drop request whose error's message fits is a request of the rack, as any.
      const down = { id: 2, op: "down", need: "kv", link: 9, error };
      expect(out(down, toDevice)).toEqual({
        act: "back",
        back: [{ id: 2, ok: false, error: requestError(["store"], "down") }],
      });
    }
  });

  // @decision .agents/decisions/261212_081412-strings-across-a-process.md#an-error-whose-message-cant-cross
  test("an error's message of the bound's length crosses cut to 1,024 characters, its first 980 and the note, with its code and without its data", () => {
    for (const fill of ["x", "Ā"]) {
      const message = fill.repeat(bounds.string);
      const error = { code: "RACK_DEVICE_FAULT", message, data: { more: 1 } };
      const kept = { code: "RACK_DEVICE_FAULT", message: `${fill.repeat(980)}${note}` };
      for (const [sent, lane] of withError(error)) {
        const outcome = out(sent, lane);
        expect(outcome).toEqual(send({ ...sent, error: kept }));
        if (outcome.act !== "send") throw new Error(`expected a send, not ${outcome.act}`);
        expect((outcome.message as { error: WireError }).error.message).toHaveLength(1_024);
      }
    }
    // A message a character shorter, of one-byte or two-byte characters, isn't cut: the bound
    // counts characters as `length` counts them. It crosses whole with the error's data, and
    // without data that can't cross, which a refusal drops. A down, a drop, or a fail request whose
    // error's message fits is a request of the rack, as any.
    for (const fill of ["x", "Ā"]) {
      const message = fill.repeat(bounds.string - 1);
      for (const [sent, lane] of withError({ code: "E", message, data: 1 })) {
        expect(out(sent, lane)).toEqual(send(sent));
      }
      for (const [sent, lane] of withError({ code: "E", message, data: sab() })) {
        const refused = ["down", "drop", "fail"].includes(String(sent.op));
        expect(out(sent, lane)).toEqual(
          refused
            ? {
                act: "back",
                back: [{ id: sent.id, ok: false, error: requestError(["store"], String(sent.op)) }],
              }
            : send({ ...sent, error: { code: "E", message } }),
        );
      }
    }
  });

  // @decision .agents/decisions/261212_081412-strings-across-a-process.md#an-error-whose-message-cant-cross
  test("keeps 979 characters of an error's message where the 980th is the first half of a surrogate pair", () => {
    const message = `${"x".repeat(979)}😀${"x".repeat(bounds.string - 981)}`;
    expect(message).toHaveLength(bounds.string);
    const kept = { code: "E", message: `${"x".repeat(979)}${note}` };
    expect(kept.message).toHaveLength(1_023);
    for (const [sent, lane] of withError({ code: "E", message })) {
      expect(out(sent, lane)).toEqual(send({ ...sent, error: kept }));
    }
  });

  // @decision .agents/decisions/261212_081412-strings-across-a-process.md#an-error-whose-message-cant-cross
  test("walks a down or a drop request again once its message is cut, and gives one that still can't cross RACK_INVALID_CONFIG", () => {
    const error = { code: "RACK_DEVICE_FAULT", message: long };
    const refused = (id: number, what: string): Outcome => ({
      act: "back",
      back: [{ id, ok: false, error: requestError(["store"], what) }],
    });
    const down = { id: 2, op: "down", need: long, link: 9, error };
    expect(out(down, toDevice)).toEqual(refused(2, "down"));
    const boxed = { id: 2, op: "down", need: "kv", link: 9, error, other: tooLong()[1] };
    expect(out(boxed, toDevice)).toEqual(refused(2, "down"));
    const drop = { id: 3, op: "drop", link: 9, error, other: long };
    expect(out(drop, toDevice)).toEqual(refused(3, "drop"));
    // Once cut, a request that can cross crosses, its other fields as they came.
    const crossing = { id: 2, op: "down", need: shorter, link: 9, error };
    expect(out(crossing, toDevice)).toEqual(
      send({ ...crossing, error: { code: "RACK_DEVICE_FAULT", message: cut } }),
    );
  });

  // A refusal reads the error of a down or a drop request only to cut its message. Without an
  // error whose code and message are text, which only a defect of racku's sends, such a request
  // that can't cross stays as P1 has it, and the relay doesn't throw.
  // @decision .agents/decisions/261212_081412-strings-across-a-process.md#an-error-whose-message-cant-cross
  test("gives a down or a drop request that can't cross, whose error isn't a code and a message of text, RACK_INVALID_CONFIG", () => {
    const refused = (id: number, what: string): Outcome => ({
      act: "back",
      back: [{ id, ok: false, error: requestError(["store"], what) }],
    });
    /** The requests with `error`, or without one when it is `undefined`, that can't cross. */
    const requests = (error: unknown): [Record<string, unknown>, string][] => {
      const field = error === undefined ? {} : { error };
      return [
        [{ id: 2, op: "down", need: "kv", link: 9, ...field, extra: sab() }, "down"],
        [{ id: 2, op: "down", need: long, link: 9, ...field }, "down"],
        [{ id: 3, op: "drop", link: 9, ...field, extra: sab() }, "drop"],
        [{ id: 3, op: "drop", link: 9, ...field, other: long }, "drop"],
      ];
    };
    for (const error of [
      undefined,
      null,
      "failed",
      { code: 1, message: "m" },
      { code: "E", message: 5 },
    ]) {
      for (const [request, what] of requests(error)) {
        const id = request.id as number;
        expect(out(request, toDevice)).toEqual(refused(id, what));
        expect(refusal(request, toDevice, bounds)).toEqual(refused(id, what));
      }
    }
    // So does a request whose only string too long to cross is its error's message, when the
    // error's code isn't text: the relay doesn't cut such an error, nor send it.
    for (const code of [1, null]) {
      for (const [request, what] of [
        [{ id: 2, op: "down", need: "kv", link: 9, error: { code, message: long } }, "down"],
        [{ id: 3, op: "drop", link: 9, error: { code, message: long } }, "drop"],
      ] as const) {
        expect(out(request, toDevice)).toEqual(refused(request.id, what));
        expect(refusal(request, toDevice, bounds)).toEqual(refused(request.id, what));
      }
    }
  });

  // @doc docs/guides/data.md#what-crosses-a-process
  // @decision .agents/decisions/261212_081412-strings-across-a-process.md#an-error-whose-message-cant-cross
  test("gives an error whose code has the bound's length the refusal of its kind, at once", () => {
    for (const error of [
      { code: long, message: "failed", data: 1 },
      { code: long, message: long },
    ]) {
      // A failed result, a stream's error, and a stream's cancel: the error of their lane.
      for (const [lane, refused] of [
        [toConsumerOnLink, outputError(["memkv", "kv"])],
        [toConsumerOnData, outputError(["memkv"])],
      ] as const) {
        expect(out({ t: "result", id: 4, ok: false, error }, lane)).toEqual(
          send({ t: "result", id: 4, ok: false, error: refused }),
        );
      }
      for (const k of ["error", "cancel"]) {
        for (const [lane, refused] of [
          [toProvider, inputError(["kv"])],
          [toConsumerOnLink, outputError(["memkv", "kv"])],
          [toConsumerOnData, outputError(["memkv"])],
        ] as const) {
          expect(out({ t: "stream", k, s: 6, error }, lane)).toEqual(
            send({ t: "stream", k, s: 6, error: refused }),
          );
        }
      }
      // A failed reply: RACK_HOOK_FAILED, named by the request that it answers.
      expect(out({ id: 4, ok: false, error }, toRack)).toEqual(
        send({ id: 4, ok: false, error: replyError("snapshot") }),
      );
      expect(out({ id: 9, ok: false, error }, toRack)).toEqual(
        send({ id: 9, ok: false, error: replyError("a request") }),
      );
      // A failed answer, whose codes are the rack's, is malformed, and a down or a drop request
      // gets RACK_INVALID_CONFIG.
      expect(out({ op: "answer", id: 1, ok: false, error }, toDevice)).toEqual({
        act: "malformed",
      });
      for (const [request, what] of [
        [{ id: 2, op: "down", need: "kv", link: 9, error }, "down"],
        [{ id: 3, op: "drop", link: 9, error }, "drop"],
      ] as const) {
        expect(out(request, toDevice)).toEqual({
          act: "back",
          back: [{ id: request.id, ok: false, error: requestError(["store"], what) }],
        });
      }
    }
    // An error whose code is a character shorter, of one-byte or two-byte characters, keeps it.
    for (const fill of ["x", "Ā"]) {
      const code = fill.repeat(bounds.string - 1);
      for (const [sent, lane] of withError({ code, message: long, data: sab() })) {
        expect(out(sent, lane)).toEqual(send({ ...sent, error: { code, message: cut } }));
      }
    }
  });

  // @decision .agents/decisions/261212_081412-strings-across-a-process.md#log-notices-and-the-relays-own-entries
  test("drops as malformed a log notice whose data, message that isn't text, cut, or other field holds one", () => {
    const notices = (value: unknown, boxed: unknown): unknown[] => [
      { op: "log", level: "warn", message: "forged", data: value },
      { op: "log", level: "warn", message: boxed },
      { op: "log", level: "warn", message: "forged", cut: value },
      { op: "log", level: "warn", message: "forged", data: "{}", other: [value] },
    ];
    const [longText, longBoxed] = tooLong();
    for (const notice of notices(longText, longBoxed)) {
      expect(out(notice, toRack)).toEqual({ act: "malformed" });
    }
    const [shortText, shortBoxed] = fits();
    for (const notice of notices(shortText, shortBoxed))
      expect(out(notice, toRack)).toEqual(send(notice));
  });

  // @decision .agents/decisions/261212_081412-strings-across-a-process.md#outcomes-by-kind
  test("drops as malformed a watchdog, an ask, or a listeners notice that holds one, as the Worker host sends them", () => {
    const notices = (value: unknown): unknown[] => [
      { op: "watchdog", index: 0, armed: { name: value, timeout: 1_000 } },
      {
        op: "ask",
        id: 1,
        ask: { kind: "reserve", hostname: value, declared: 8_080, ordinal: 0, port: 0 },
      },
      { op: "listeners", listeners: [{ index: 0, url: value, listening: true, certificates: [] }] },
    ];
    for (const value of tooLong()) {
      for (const notice of notices(value))
        expect(out(notice, toRack)).toEqual({ act: "malformed" });
    }
    for (const value of fits()) {
      for (const notice of notices(value)) expect(out(notice, toRack)).toEqual(send(notice));
    }
  });

  // @decision .agents/decisions/261212_081412-strings-across-a-process.md#outcomes-by-kind
  test("drops as malformed a hold, a taken, a sub, an unsub, a cancel, a stream's chunk, end, or credit, an answer that succeeded, and a message that is one", () => {
    const messages = (value: unknown): [unknown, Lane][] => [
      [{ t: "hold", token: 1, value }, toProvider],
      [{ t: "hold", token: 1, value }, toConsumerOnLink],
      [{ t: "taken", count: 1, value }, toProvider],
      [{ t: "sub", event: value }, toProvider],
      [{ t: "unsub", event: value }, toProvider],
      [{ t: "cancel", id: 1, value }, toProvider],
      [{ t: "stream", k: "chunk", s: 1, data: value }, toProvider],
      [{ t: "stream", k: "chunk", s: 1, data: value }, toConsumerOnLink],
      [{ t: "stream", k: "end", s: 1, value }, toProvider],
      [{ t: "stream", k: "end", s: 1, value }, toConsumerOnData],
      [{ t: "stream", k: "credit", s: 1, bytes: 1, value }, toProvider],
      [{ t: "stream", k: "credit", s: 1, bytes: 1, value }, toConsumerOnLink],
      [{ op: "answer", id: 1, ok: true, value }, toDevice],
      [value, toProvider],
      [value, toConsumerOnLink],
      [value, toConsumerOnData],
      [value, toDevice],
      [value, toRack],
    ];
    for (const value of tooLong()) {
      for (const [message, lane] of messages(value)) {
        expect(out(message, lane)).toEqual({ act: "malformed" });
      }
    }
    for (const value of fits()) {
      for (const [message, lane] of messages(value))
        expect(out(message, lane)).toEqual(send(message));
    }
  });

  // @decision .agents/decisions/261212_081412-strings-across-a-process.md#an-error-whose-message-cant-cross
  test("refusal() takes the bounds too, and cuts no message shorter than the real bound", () => {
    // send() refuses a failed result whose error's data holds a WebAssembly.Module, which the walk
    // passes, and the relay then takes the outcome of its kind.
    const module = new WebAssembly.Module(EMPTY_WASM);
    const failed = {
      t: "result",
      id: 4,
      ok: false,
      error: { code: "E", message: long, data: module },
    };
    expect(refusal(failed, toConsumerOnLink, bounds)).toEqual(
      send({ t: "result", id: 4, ok: false, error: { code: "E", message: cut } }),
    );
    expect(refusal(failed, toConsumerOnLink)).toEqual(
      send({ t: "result", id: 4, ok: false, error: { code: "E", message: long } }),
    );
  });
});

describe("messages whose objects and keys reach the bound", () => {
  // A smaller count, of a few thousand, passed through outbound() and refusal(), so that no test
  // builds a large message, with the relays' bounds on strings.
  const bounds: CrossingBounds = { ...CROSSING_BOUNDS, count: 4_096 };
  const out = (message: unknown, lane: Lane): Outcome => outbound(message, lane, bounds);
  const send = (message: unknown): Outcome => ({ act: "send", message, x: [], back: [] });

  /**
   * The count of plain data as the walk counts it, for objects and arrays that hold no other
   * property and no value twice: each object and each array one, each key of an object one, and
   * each index of an array one, holes included.
   */
  const counted = (value: unknown): number => {
    if (typeof value !== "object" || value === null) return 0;
    if (Array.isArray(value)) {
      let count = 1 + value.length;
      for (const item of value) count += counted(item);
      return count;
    }
    let count = 1;
    for (const child of Object.values(value)) count += 1 + counted(child);
    return count;
  };

  /** A message that `make` builds around an array of zeros, the filler, by its count. */
  type Make = (filler: number[]) => Record<string, unknown>;

  /**
   * `make`'s message with a filler whose length brings the message's count to the bound, and the
   * same with a filler one shorter, whose count is one less. Each index of the filler counts one.
   */
  const edge = (make: Make): [Record<string, unknown>, Record<string, unknown>] => {
    const length = bounds.count - counted(make([]));
    return [make(new Array(length).fill(0)), make(new Array(length - 1).fill(0))];
  };

  // @decision .agents/decisions/261215_024251-keys-across-a-process.md#outcomes-by-kind
  test("a call that reaches it, in its input or in another field, fails with RACK_INVALID_INPUT, back to its caller, and its input stream is cancelled", () => {
    const calls: Make[] = [
      (filler) => ({
        t: "call",
        id: 7,
        member: "put",
        input: { key: filler },
        deadline: 1,
        idle: 1,
      }),
      (filler) => ({
        t: "call",
        id: 7,
        member: "put",
        input: 1,
        deadline: 1,
        idle: 1,
        extra: filler,
      }),
    ];
    for (const make of calls) {
      const [at, below] = edge(make);
      expect(out(at, toProvider)).toEqual({
        act: "back",
        back: [{ t: "result", id: 7, ok: false, error: inputError(["kv"]) }],
      });
      expect(out(below, toProvider)).toEqual(send(below));
    }
    const [streamed, streamedBelow] = edge((input) => ({
      t: "call",
      id: 8,
      member: "put",
      input,
      stream: ["b", 3],
    }));
    expect(out(streamed, toProvider)).toEqual({
      act: "back",
      back: [
        { t: "result", id: 8, ok: false, error: inputError(["kv"]) },
        { t: "stream", k: "cancel", s: 3, error: inputError(["kv"]) },
      ],
    });
    expect(out(streamedBelow, toProvider)).toEqual(send(streamedBelow));
  });

  // @decision .agents/decisions/261215_024251-keys-across-a-process.md#outcomes-by-kind
  test("a result that succeeded and reaches it gives RACK_INVALID_OUTPUT in its place, and its output stream is cancelled", () => {
    const lanes: [Lane, string[]][] = [
      [toConsumerOnLink, ["memkv", "kv"]],
      [toConsumerOnData, ["memkv"]],
    ];
    for (const [lane, where] of lanes) {
      const failure = { t: "result", id: 2, ok: false, error: outputError(where) };
      const [at, below] = edge((filler) => ({
        t: "result",
        id: 2,
        ok: true,
        value: { v: filler },
      }));
      expect(out(at, lane)).toEqual(send(failure));
      expect(out(below, lane)).toEqual(send(below));
      const [streamed, streamedBelow] = edge((value) => ({
        t: "result",
        id: 2,
        ok: true,
        value,
        stream: [null, 5],
      }));
      expect(out(streamed, lane)).toEqual({
        act: "send",
        message: failure,
        x: [],
        back: [{ t: "stream", k: "cancel", s: 5, error: outputError(where) }],
      });
      expect(out(streamedBelow, lane)).toEqual(send(streamedBelow));
    }
  });

  // @decision .agents/decisions/261215_024251-keys-across-a-process.md#outcomes-by-kind
  test("an event that reaches it doesn't arrive, and is reported as taken", () => {
    const [at, below] = edge((payload) => ({ t: "event", event: "changed", payload }));
    expect(out(at, toConsumerOnLink)).toEqual({ act: "event", event: "changed" });
    // A data channel carries no events.
    expect(out(at, toConsumerOnData)).toEqual({ act: "malformed" });
    expect(out(below, toConsumerOnLink)).toEqual(send(below));
  });

  // @decision .agents/decisions/261215_024251-keys-across-a-process.md#outcomes-by-kind
  test("a request of the rack that reaches it, in a configuration, a state, or another field, fails with RACK_INVALID_CONFIG, back to the rack", () => {
    const requests: [Make, string][] = [
      [(filler) => ({ id: 1, op: "boot", name: "store", config: { limit: filler } }), "boot"],
      [(config) => ({ id: 2, op: "describe", config }), "describe"],
      [(state) => ({ id: 3, op: "hook", hook: "restore", state, from: "abc" }), "restore"],
      [
        (extra) => ({ id: 4, op: "link", need: "kv", link: 9, provider: "memkv.kv", extra }),
        "link",
      ],
    ];
    for (const [make, what] of requests) {
      const [at, below] = edge(make);
      expect(out(at, toDevice)).toEqual({
        act: "back",
        back: [{ id: at.id, ok: false, error: requestError(["store"], what) }],
      });
      expect(out(below, toDevice)).toEqual(send(below));
    }
  });

  // @decision .agents/decisions/261215_024251-keys-across-a-process.md#outcomes-by-kind
  test("a reply that succeeded and reaches it gives RACK_HOOK_FAILED in its place", () => {
    const [at, below] = edge((counts) => ({ id: 4, ok: true, value: { counts } }));
    expect(out(at, toRack)).toEqual(send({ id: 4, ok: false, error: replyError("snapshot") }));
    expect(out(below, toRack)).toEqual(send(below));
    // FRU data, or any other value.
    const [fru, fruBelow] = edge((extra) => ({
      id: 5,
      ok: true,
      value: { model: "m", height: 1, extra },
    }));
    expect(out(fru, toRack)).toEqual(send({ id: 5, ok: false, error: replyError("a request") }));
    expect(out(fruBelow, toRack)).toEqual(send(fruBelow));
  });

  // @decision .agents/decisions/261215_024251-keys-across-a-process.md#outcomes-by-kind
  test("an error whose data reaches it crosses with its code and its message, without its data", () => {
    const failed = (data: unknown) => ({ code: "E_MINE", message: "failed", data });
    const errors: [Make, Lane][] = [
      [(data) => ({ t: "result", id: 4, ok: false, error: failed(data) }), toConsumerOnLink],
      [(data) => ({ t: "result", id: 4, ok: false, error: failed(data) }), toConsumerOnData],
      [(data) => ({ id: 9, ok: false, error: failed(data) }), toRack],
      [(data) => ({ op: "answer", id: 1, ok: false, error: failed(data) }), toDevice],
    ];
    // A stream's error, which its sending end sends, travels toward the provider for a call's input
    // stream and toward the consumer for a result's output stream, and its cancel, which its
    // receiving end sends, the other way round. Toward the consumer, each goes on a link or on the
    // data channel.
    for (const k of ["error", "cancel"]) {
      for (const lane of [toProvider, toConsumerOnLink, toConsumerOnData]) {
        errors.push([(data) => ({ t: "stream", k, s: 6, error: failed(data) }), lane]);
      }
    }
    for (const [make, lane] of errors) {
      const [at, below] = edge(make);
      expect(out(at, lane)).toEqual(send({ ...at, error: { code: "E_MINE", message: "failed" } }));
      expect(out(below, lane)).toEqual(send(below));
    }
    // A down or a drop request whose error's message fits is a request of the rack, as any.
    const requests: [Make, string][] = [
      [(data) => ({ id: 2, op: "down", need: "kv", link: 9, error: failed(data) }), "down"],
      [(data) => ({ id: 3, op: "drop", link: 9, error: failed(data) }), "drop"],
    ];
    for (const [make, what] of requests) {
      const [at, below] = edge(make);
      expect(out(at, toDevice)).toEqual({
        act: "back",
        back: [{ id: at.id, ok: false, error: requestError(["store"], what) }],
      });
      expect(out(below, toDevice)).toEqual(send(below));
    }
  });

  // @decision .agents/decisions/261215_024251-keys-across-a-process.md#outcomes-by-kind
  test("drops as malformed a notice of the Worker host, or a message of another kind without a refusal, that reaches it", () => {
    const messages: [Make, Lane][] = [
      [(data) => ({ op: "log", level: "warn", message: "forged", data }), toRack],
      [
        (extra) => ({ op: "watchdog", index: 0, armed: { name: "loop", timeout: 1_000, extra } }),
        toRack,
      ],
      [
        (extra) => ({
          op: "ask",
          id: 1,
          ask: { kind: "reserve", hostname: "h", declared: 8_080, ordinal: 0, port: 0, extra },
        }),
        toRack,
      ],
      [
        (certificates) => ({
          op: "listeners",
          listeners: [{ index: 0, url: "u", listening: true, certificates }],
        }),
        toRack,
      ],
      [(value) => ({ t: "hold", token: 1, value }), toProvider],
      [(value) => ({ t: "hold", token: 1, value }), toConsumerOnLink],
      [(value) => ({ t: "taken", count: 1, value }), toProvider],
      [(value) => ({ t: "sub", event: "e", value }), toProvider],
      [(value) => ({ t: "unsub", event: "e", value }), toProvider],
      [(value) => ({ t: "cancel", id: 1, value }), toProvider],
      [(value) => ({ op: "answer", id: 1, ok: true, value }), toDevice],
    ];
    // A stream's chunk and end, which its sending end sends, and its credit, which its receiving
    // end sends, travel toward the provider and toward the consumer, on a link or on the data
    // channel, as its error and its cancel do.
    const streamed: Make[] = [
      (data) => ({ t: "stream", k: "chunk", s: 1, data }),
      (value) => ({ t: "stream", k: "end", s: 1, value }),
      (value) => ({ t: "stream", k: "credit", s: 1, bytes: 1, value }),
    ];
    for (const make of streamed) {
      for (const lane of [toProvider, toConsumerOnLink, toConsumerOnData]) {
        messages.push([make, lane]);
      }
    }
    for (const [make, lane] of messages) {
      const [at, below] = edge(make);
      expect({ at, outcome: out(at, lane) }).toEqual({ at, outcome: { act: "malformed" } });
      expect(out(below, lane)).toEqual(send(below));
    }
    // A message that is itself an array, whose length brings its count to the bound, and one an
    // item shorter, which is sent as it came.
    const array = new Array(bounds.count - 1).fill(0);
    const shorter = new Array(bounds.count - 2).fill(0);
    for (const lane of [toProvider, toConsumerOnLink, toConsumerOnData, toDevice, toRack]) {
      expect(out(array, lane)).toEqual({ act: "malformed" });
      expect(out(shorter, lane)).toEqual(send(shorter));
    }
  });

  // @decision .agents/decisions/261215_024251-keys-across-a-process.md#the-bound
  test("outbound() counts to 2^22 when no bound is passed", () => {
    // The call counts 8 beside its input's indices: itself, its six keys, and its input.
    const call = (length: number) => ({
      t: "call",
      id: 7,
      member: "put",
      input: new Array(length),
      deadline: 1,
      idle: 1,
    });
    const refused: Outcome = {
      act: "back",
      back: [{ t: "result", id: 7, ok: false, error: inputError(["kv"]) }],
    };
    expect(outbound(call(2 ** 22 - 8), toProvider)).toEqual(refused);
    const fits = call(2 ** 22 - 9);
    const outcome = outbound(fits, toProvider);
    expect(outcome.act === "send" && outcome.message === fits).toBe(true);
  });
});

describe("a refusal's own error", () => {
  /** A name of more than 1,024 characters of `fill`, as the errors hold it. */
  const cut = (fill: string): string => `${fill.repeat(1_023)}…`;
  const input = (place: string) => `${place}: the input holds a value that can't cross a process`;
  const output = (place: string) => `${place}: the output holds a value that can't cross a process`;
  const deactivate = (place: string) =>
    `${place}: the deactivate request holds a value that can't cross a process`;

  // A device declares its names with no bound on their length, and a relay sends a refusal's
  // error without walking it again, so each error cuts each name of its place before it joins it.
  // @doc docs/guides/data.md#what-crosses-a-process
  // @decision .agents/decisions/261215_024251-keys-across-a-process.md#a-refusals-own-error
  // @decision .agents/decisions/261215_024251-keys-across-a-process.md#tests
  test("names each name of its place cut to 1,024 characters, its first 1,023 and …, joined with a dot, in messages of 2,101, 2,102, and 1,089 characters, and a name of 1,024 whole", () => {
    expect(NAME_MAX).toBe(1_024);
    for (const length of [1_025, 1_000_000]) {
      const device = "d".repeat(length);
      const port = "p".repeat(length);
      for (const [error, code, message] of [
        [inputError([device, port]), "RACK_INVALID_INPUT", input(`${cut("d")}.${cut("p")}`)],
        [outputError([device, port]), "RACK_INVALID_OUTPUT", output(`${cut("d")}.${cut("p")}`)],
        [requestError([device], "deactivate"), "RACK_INVALID_CONFIG", deactivate(cut("d"))],
      ] as const) {
        // The lengths first, then the texts compared as a boolean: a failed toBe() of an error
        // that held a whole name would print it.
        expect({ code: error.code, length: error.message.length }).toEqual({
          code,
          length: message.length,
        });
        expect(error.message === message).toBe(true);
      }
    }
    expect(inputError(["d".repeat(1_025), "p".repeat(1_025)]).message).toHaveLength(2_101);
    expect(outputError(["d".repeat(1_025), "p".repeat(1_025)]).message).toHaveLength(2_102);
    expect(requestError(["d".repeat(1_025)], "deactivate").message).toHaveLength(1_089);
    // A name of 1,024 characters stays whole, and the messages are as long as they get.
    const device = "d".repeat(1_024);
    const port = "p".repeat(1_024);
    expect(inputError([device, port])).toEqual({
      code: "RACK_INVALID_INPUT",
      message: input(`${device}.${port}`),
    });
    expect(outputError([device, port])).toEqual({
      code: "RACK_INVALID_OUTPUT",
      message: output(`${device}.${port}`),
    });
    expect(requestError([device], "deactivate")).toEqual({
      code: "RACK_INVALID_CONFIG",
      message: deactivate(device),
    });
    expect(outputError([device, port]).message).toHaveLength(2_102);
    // A name whose 1,023rd and 1,024th characters are the two halves of a character outside the
    // Basic Multilingual Plane keeps its first 1,022 and `…`, so that the cut doesn't split them.
    const paired = `${"d".repeat(1_022)}😀${"d".repeat(10)}`;
    expect(outputError([paired, "kv"]).message).toBe(output(`${"d".repeat(1_022)}….kv`));
  });

  // Without the cut, each error would hold a string of 2^28 characters or more, which the walk
  // refuses, and which Bun's IPC can't carry past 2^30 - 1.
  // @decision .agents/decisions/261215_024251-keys-across-a-process.md#a-refusals-own-error
  // @decision .agents/decisions/261215_024251-keys-across-a-process.md#tests
  test("cuts names of 2^28 characters so, and outbound() sends a refusal so worded on a lane whose names are that long, which the walk passes", () => {
    // One flat string of 2^28 one-byte characters, 256 MiB, which the cut reads the start of.
    const name = "n".repeat(2 ** 28);
    const both = `${cut("n")}.${cut("n")}`;
    const result = outbound(
      { t: "result", id: 2, ok: true, value: sab() },
      { to: "consumer", where: [name, name], link: true },
    );
    if (result.act !== "send") throw new Error(`expected a send, not ${result.act}`);
    const failure = result.message as { error: WireError };
    expect(failure.error.code).toBe("RACK_INVALID_OUTPUT");
    expect(failure.error.message.length).toBe(2_102);
    expect(failure.error.message === output(both)).toBe(true);
    expect(crossing(result.message)).toEqual([]);
    // A refused call's failed result, and a refused request's failed reply, which go back.
    const call = outbound(
      { t: "call", id: 7, member: "put", input: sab(), deadline: 1, idle: 1 },
      { to: "provider", where: [name, name] },
    );
    const request = outbound(
      { id: 3, op: "hook", hook: "deactivate", extra: sab() },
      { to: "device", where: [name] },
    );
    for (const [outcome, message] of [
      [call, input(both)],
      [request, deactivate(cut("n"))],
    ] as const) {
      if (outcome.act !== "back") throw new Error(`expected a back, not ${outcome.act}`);
      const { error } = outcome.back[0] as { error: WireError };
      expect(error.message.length).toBe(message.length);
      expect(error.message === message).toBe(true);
      expect(crossing(outcome.back)).toEqual([]);
    }
  });
});

describe("sendFailure()", () => {
  test("takes a DataCloneError or a RangeError for a refusal, and the closed channel apart", () => {
    let cloneError: unknown;
    try {
      structuredClone(() => 1);
    } catch (error) {
      cloneError = error;
    }
    expect(sendFailure(cloneError)).toBe("refused");
    expect(sendFailure(new DOMException("too big", "DataCloneError"))).toBe("refused");
    expect(sendFailure(new RangeError("Maximum call stack size exceeded."))).toBe("refused");
    expect(
      sendFailure(new Error("Subprocess.send() can only be used if an IPC channel is open.")),
    ).toBe("closed");
    expect(
      sendFailure(new Error("Subprocess.send() cannot be used after the process has exited.")),
    ).toBe("closed");
    // By its code, whatever a later Bun words it.
    const reworded = Object.assign(new Error("the channel is closed"), {
      code: "ERR_IPC_CHANNEL_CLOSED",
    });
    expect(sendFailure(reworded)).toBe("closed");
    expect(sendFailure(Object.assign(new Error("closed"), { code: "EPIPE" }))).toBe("failed");
    expect(sendFailure(new Error("Subprocess.send() failed"))).toBe("failed");
    expect(sendFailure(new TypeError("x is not a function"))).toBe("failed");
    expect(sendFailure("a thrown string")).toBe("failed");
    expect(sendFailure(undefined)).toBe("failed");
  });

  // @decision .agents/decisions/261212_081412-strings-across-a-process.md#a-message-too-large-to-serialize
  test("takes Bun's TypeError for a message too large to serialize for a refusal, and any other TypeError for a failure", () => {
    // Bun 1.4.4's send() throws it, with no code, past its serializer's cap of 2^31 - 1 bytes.
    expect(sendFailure(new TypeError("Type error"))).toBe("refused");
    expect(sendFailure(Object.assign(new TypeError("Type error"), { code: "ERR_X" }))).toBe(
      "failed",
    );
    expect(sendFailure(Object.assign(new TypeError("Type error"), { code: undefined }))).toBe(
      "failed",
    );
    expect(sendFailure(new TypeError("Type error."))).toBe("failed");
    expect(sendFailure(new TypeError("Unable to deserialize data."))).toBe("failed");
    expect(sendFailure(new TypeError(""))).toBe("failed");
    // An error of another name with the same message is no refusal either.
    expect(sendFailure(new Error("Type error"))).toBe("failed");
  });

  test("takes the errors that Bun's send() throws as they come", async () => {
    const ready = Promise.withResolvers<void>();
    const child = Bun.spawn([process.execPath, join(import.meta.dir, "fixtures", "ipc-child.ts")], {
      ipc(message) {
        if (message === "ready") ready.resolve();
      },
      serialization: "advanced",
      stdio: ["ignore", "inherit", "inherit"],
    });
    try {
      await ready.promise;
      const thrown = (value: unknown): unknown => {
        try {
          child.send(value);
          return undefined;
        } catch (error) {
          return error;
        }
      };
      const outcome = (value: unknown): string => {
        const error = thrown(value);
        return error === undefined ? "sent" : sendFailure(error);
      };
      let deep: unknown = 0;
      for (let level = 0; level < 100_000; level++) deep = { deep };
      expect(outcome({ module: new WebAssembly.Module(EMPTY_WASM) })).toBe("refused");
      expect(outcome(deep)).toBe("refused");
      // The channel carries the next message.
      expect(outcome({ next: 1 })).toBe("sent");
      child.disconnect();
      const afterDisconnect = thrown({ after: "disconnect" });
      expect(sendFailure(afterDisconnect)).toBe("closed");
      expect((afterDisconnect as { code?: unknown }).code).toBe("ERR_IPC_CHANNEL_CLOSED");
      await child.exited;
      const afterExit = thrown({ after: "exit" });
      expect(sendFailure(afterExit)).toBe("closed");
      expect((afterExit as { code?: unknown }).code).toBe("ERR_IPC_CHANNEL_CLOSED");
    } finally {
      child.kill();
    }
  });
});

describe("a log notice at the bound of a log entry's message, through Bun's IPC", () => {
  /** What the Worker of `long-log-worker.ts`, which stands for the bridge, answers. */
  interface Arrival {
    failed?: string;
    [field: string]: unknown;
  }

  // @decision .agents/decisions/261212_044259-log-entry-bounds.md#tests
  test.each([
    ["one-byte", "x"],
    ["two-byte", "Ā"],
  ])(
    "a message of 16,384 %s characters crosses whole from a child into a Worker, which the check takes",
    async (width, fill) => {
      // A receiver that fails to take the notice ends the Worker, as it would end the bridge's,
      // and not the test's process.
      const worker = new Worker(join(import.meta.dir, "fixtures", "long-log-worker.ts"));
      const closed = new Promise<void>((resolve) => {
        worker.addEventListener("close", () => resolve());
      });
      try {
        const arrival = await new Promise<Arrival>((resolve, reject) => {
          worker.addEventListener("message", (event) => resolve((event as MessageEvent).data));
          worker.addEventListener("error", (event) => {
            reject(new Error(`the Worker failed: ${(event as ErrorEvent).message}`));
          });
          void closed.then(() => reject(new Error("the Worker ended before it answered")));
          worker.postMessage(width);
        });
        if (arrival.failed !== undefined) throw new Error(arrival.failed);
        expect(arrival).toEqual({
          kind: "control",
          length: 16_384,
          head: `<${fill}${fill}`,
          tail: `${fill}${fill}>`,
          level: "info",
          data: JSON.stringify("Ā".repeat(4_094)),
          taken: true,
          next: "sent",
        });
      } finally {
        worker.terminate();
        await closed;
      }
    },
    // More than the child's limit of 20 s, so that a child that hangs ends, and the Worker
    // answers, within the test.
    30_000,
  );
});

describe("strings at the edge of the bounds, through Bun's IPC", () => {
  // Each test's crossings, its children's starts, and the making of its strings take a few seconds
  // on the workstation, longer on a slow runner, where bun:test ends a test after 5 s by default.
  // More than the Worker's bound on its round, 50 s, past which it kills the child that it runs
  // and answers with the failure, so that a child that hangs, in either direction, ends within
  // its test.
  const TIMEOUT = 60_000;

  /** What `long-string-worker.ts`, which stands for the bridge, answers for one direction. */
  interface Direction {
    /** What arrived of the strings: a string's length and ends, or the boxed strings' lengths. */
    seen: unknown;
    /** From the start of `send()` by the sender's clock until the receiver had it, by its own. */
    crossing: number;
    /** How long `send()` held the sender. */
    held: number;
    next: boolean;
    /** What `outbound()` gave the message with a character more. */
    refused: unknown;
  }

  /**
   * Runs a round in a Worker of the test's process, which starts the child as the bridge starts
   * the host's process, so that a receiver's failure ends the Worker or the child, and fails the
   * test, not the test's process.
   */
  async function round(name: "long" | "boxed"): Promise<{ down: Direction; up: Direction }> {
    const worker = new Worker(join(import.meta.dir, "fixtures", "long-string-worker.ts"));
    const closed = new Promise<void>((resolve) => {
      worker.addEventListener("close", () => resolve());
    });
    try {
      const answer = await new Promise<{ failed?: string; down: Direction; up: Direction }>(
        (resolve, reject) => {
          worker.addEventListener("message", (event) => resolve((event as MessageEvent).data));
          worker.addEventListener("error", (event) => {
            reject(new Error(`the Worker failed: ${(event as ErrorEvent).message}`));
          });
          void closed.then(() => reject(new Error("the Worker ended before it answered")));
          worker.postMessage(name);
        },
      );
      if (answer.failed !== undefined) throw new Error(answer.failed);
      return answer;
    } finally {
      worker.terminate();
      await closed;
    }
  }

  /** Writes how long each direction's crossing took, and how long `send()` held its sender. */
  function write(what: string, answer: { down: Direction; up: Direction }): void {
    for (const [direction, { crossing, held }] of [
      ["down, in a call from the bridge to the host", answer.down],
      ["up, in a result from the host to the bridge", answer.up],
    ] as const) {
      console.log(
        `chassis: ${what} crossed Bun's IPC ${direction} in ${crossing.toFixed(1)} ms, from the ` +
          `start of send() until the receiver had it, by the two processes' clocks; send() held ` +
          `the sender for ${held.toFixed(1)} ms`,
      );
    }
  }

  // @decision .agents/decisions/261212_081412-strings-across-a-process.md#tests
  test(
    "a one-byte string of 2^28 - 1 characters crosses whole each way, and outbound() refuses one a character longer",
    async () => {
      const answer = await round("long");
      write("a string of 2^28 - 1 one-byte characters", answer);
      const whole = { length: 2 ** 28 - 1, head: "<xx", tail: "xx>" };
      const { down, up } = answer;
      expect({ seen: down.seen, next: down.next, refused: down.refused }).toEqual({
        seen: whole,
        next: true,
        refused: { act: "back", code: "RACK_INVALID_INPUT" },
      });
      expect({ seen: up.seen, next: up.next, refused: up.refused }).toEqual({
        seen: whole,
        next: true,
        refused: { act: "send", code: "RACK_INVALID_OUTPUT" },
      });
    },
    TIMEOUT,
  );

  // @decision .agents/decisions/261212_081412-strings-across-a-process.md#tests
  test(
    "boxed strings of 2^16 - 1 characters in all cross each way, send() holding its thread under 1,000 ms, and outbound() refuses 2^16",
    async () => {
      const answer = await round("boxed");
      write("boxed strings of 2^16 - 1 characters in all", answer);
      const { down, up } = answer;
      const lengths = { boxed: [2 ** 15, 2 ** 15 - 1] };
      expect({ seen: down.seen, next: down.next, refused: down.refused }).toEqual({
        seen: lengths,
        next: true,
        refused: { act: "back", code: "RACK_INVALID_INPUT" },
      });
      expect({ seen: up.seen, next: up.next, refused: up.refused }).toEqual({
        seen: lengths,
        next: true,
        refused: { act: "send", code: "RACK_INVALID_OUTPUT" },
      });
      // The shortest watchdog timeout, past which the bound fails its purpose.
      expect(down.held).toBeLessThan(1_000);
      expect(up.held).toBeLessThan(1_000);
    },
    TIMEOUT,
  );
});

/**
 * The answer that the process of a test wrote as its last line of output, or `undefined` when
 * that line is empty or isn't a JSON object, such as when the process ended before writing it.
 */
function answerOf(output: string): Record<string, unknown> | undefined {
  try {
    const answer: unknown = JSON.parse(output.trim().split("\n").at(-1) ?? "");
    return typeof answer === "object" && answer !== null
      ? (answer as Record<string, unknown>)
      : undefined;
  } catch {
    // The line isn't JSON: the test says how the process ended instead.
    return undefined;
  }
}

describe("the serializer's cap, through Bun's IPC", () => {
  /** What `serializer-cap-worker.ts` answers for one direction. */
  interface CapAttempt {
    thrown: { name: unknown; message: unknown; code?: unknown } | null;
    verdict: string;
    held: number;
    /** What `refusal()` gave the message, and the code of its error. */
    outcome: { act: unknown; code?: unknown };
    next: boolean;
  }

  // Linux only: the error comes from Bun's serializer, before anything is written to the
  // channel, in code with no branch by system; the Linux jobs of check.yml run both the minimum
  // Bun and the latest release; and a macOS runner of GitHub has 7 GB, too little to spare the
  // 4 GiB that the test holds beside the suite.
  // @doc docs/guides/data.md#what-crosses-a-process
  // @decision .agents/decisions/261212_081412-strings-across-a-process.md#tests
  test.skipIf(process.platform !== "linux")(
    "send() of a message of strings past the cap of 2^31 - 1 bytes throws an error that sendFailure() takes for a refusal, each way, and the next message crosses",
    async () => {
      // A process of its own, in which a Worker starts the child, so that what send() holds, about
      // 4 GiB at a time, stays out of the test's process.
      const run = Bun.spawn(
        [process.execPath, join(import.meta.dir, "fixtures", "serializer-cap-process.ts")],
        { stdin: "ignore", stdout: "pipe", stderr: "inherit" },
      );
      const output = await new Response(run.stdout).text();
      const exitCode = await run.exited;
      const written = answerOf(output);
      // When the process ends before it answers, such as when the kernel kills it for its memory,
      // the test says how it ended, and what it wrote last.
      if (written === undefined) {
        throw new Error(
          `the process of the test ended with code ${exitCode} and signal ${run.signalCode} ` +
            `without its answer, after writing ${JSON.stringify(output.slice(-200))}`,
        );
      }
      const answer = written as { failed?: string; up: CapAttempt; down: CapAttempt };
      if (answer.failed !== undefined) throw new Error(answer.failed);
      for (const [direction, attempt] of [
        ["up, by the child's process.send(), as the host sends", answer.up],
        ["down, by the Worker's Subprocess.send(), as the bridge sends", answer.down],
      ] as const) {
        const { name, message, code } = attempt.thrown ?? {};
        console.log(
          `chassis: send() of two two-byte strings of 2^29 - 1 characters ${direction}, ` +
            `threw ${String(name)} with the message ${JSON.stringify(message)} and the code ` +
            `${String(code)} after ${attempt.held.toFixed(1)} ms; sendFailure() took it as ` +
            `${attempt.verdict}`,
        );
      }
      const outcome = (attempt: CapAttempt) => ({
        verdict: attempt.verdict,
        outcome: attempt.outcome,
        next: attempt.next,
      });
      expect(outcome(answer.up)).toEqual({
        verdict: "refused",
        outcome: { act: "send", code: "RACK_INVALID_OUTPUT" },
        next: true,
      });
      expect(outcome(answer.down)).toEqual({
        verdict: "refused",
        outcome: { act: "back", code: "RACK_INVALID_INPUT" },
        next: true,
      });
    },
    // Each direction takes about 2.4 s on the workstation. More than the process's own limit of
    // 50 s, so that a process that hangs ends within the test.
    60_000,
  );
});

describe("a message at the edge of the count of objects and keys, through Bun's IPC", () => {
  /** What `count-edge-worker.ts` answers for one direction. */
  interface Direction {
    /** What arrived of the array: its length and its last item. */
    seen: unknown;
    /** From the start of the sender's walk by its clock until the receiver had it, by its own. */
    crossing: number;
    /** How long the walk, `outbound()`, held the sender. */
    walk: number;
    /** How long `send()` held the sender. */
    send: number;
    /** How the sender's memory rose, as `riseFrom()` of `count-edge.ts` reads it. */
    rise: { way: "reset" | "unreset" | "none"; bytes: number | null };
    next: boolean;
    /** What `outbound()` gave the message with a number more. */
    refused: unknown;
  }

  /** About twice the rise of a sending process on the workstation, 0.64 to 0.69 GiB. */
  const RISE_MAX = 1.5 * 2 ** 30;

  // Each direction took about 3 s on the workstation, longer on a slow runner, where bun:test
  // ends a test after 5 s by default. More than the process's own limit of 50 s, so that a
  // process that hangs ends within the test.
  const TIMEOUT = 60_000;

  // It runs on every system, with the check of the rise on Linux, which reads it from /proc. A
  // macOS runner of GitHub has 7 GB, and each process holds less than 1 GiB at a time.
  // @decision .agents/decisions/261215_024251-keys-across-a-process.md#tests
  test(
    "an array of numbers that brings a call's or a result's count to 2^22 - 1 crosses each way, outbound() refuses one with a number more, and on Linux each sender's peak rises by less than 1.5 GiB",
    async () => {
      // A process of its own, in which a Worker starts the child, so that what the walk and send()
      // hold stays out of the test's process.
      const run = Bun.spawn(
        [process.execPath, join(import.meta.dir, "fixtures", "count-edge-process.ts")],
        { stdin: "ignore", stdout: "pipe", stderr: "inherit" },
      );
      const output = await new Response(run.stdout).text();
      const exitCode = await run.exited;
      const written = answerOf(output);
      if (written === undefined) {
        throw new Error(
          `the process of the test ended with code ${exitCode} and signal ${run.signalCode} ` +
            `without its answer, after writing ${JSON.stringify(output.slice(-200))}`,
        );
      }
      const answer = written as { failed?: string; down: Direction; up: Direction };
      if (answer.failed !== undefined) throw new Error(answer.failed);
      const rises = {
        reset: "read through /proc/self/clear_refs and VmHWM",
        unreset: "read against VmRSS without a reset, which can only overstate it",
      };
      for (const [direction, what, { crossing, walk, send, rise }] of [
        ["down, in a call from the bridge to the host", "4,194,295", answer.down],
        ["up, in a result from the host to the bridge", "4,194,297", answer.up],
      ] as const) {
        const rose =
          rise.way === "none" || rise.bytes === null
            ? "wasn't read on this system"
            : `rose by ${(rise.bytes / 2 ** 30).toFixed(2)} GiB, ${rises[rise.way]}`;
        console.log(
          `chassis: an array of ${what} numbers at a count of 2^22 - 1 crossed Bun's IPC ` +
            `${direction} in ${crossing.toFixed(1)} ms, from the start of the walk until the ` +
            `receiver had it, by the two processes' clocks; the walk held the sender for ` +
            `${walk.toFixed(1)} ms and send() for ${send.toFixed(1)} ms; the sender's peak ${rose}`,
        );
      }
      const outcome = (direction: Direction) => ({
        seen: direction.seen,
        next: direction.next,
        refused: direction.refused,
      });
      expect(outcome(answer.down)).toEqual({
        seen: { length: 4_194_295, last: 4_194_294 },
        next: true,
        refused: { act: "back", code: "RACK_INVALID_INPUT" },
      });
      expect(outcome(answer.up)).toEqual({
        seen: { length: 4_194_297, last: 4_194_296 },
        next: true,
        refused: { act: "send", code: "RACK_INVALID_OUTPUT" },
      });
      // A sender that can read neither its peak nor its resident set fails the test on Linux,
      // where the check finds a release or a system whose listing costs more.
      if (process.platform === "linux") {
        for (const { rise } of [answer.down, answer.up]) {
          expect(rise.way).not.toBe("none");
          expect(rise.bytes ?? Number.POSITIVE_INFINITY).toBeLessThan(RISE_MAX);
        }
      }
    },
    TIMEOUT,
  );
});

/**
 * A provider's Worker host, as the decision reads its arithmetic of a link's events: it sends an
 * event while fewer than `queueLimit` of the events that it sent aren't reported taken, counts the
 * others as dropped, and keeps the larger of its count and a `taken`'s.
 */
class Provider {
  sent = 0;
  taken = 0;
  dropped = 0;
  constructor(readonly queueLimit: number) {}
  /** Emits an event: whether it goes out on the link. */
  emit(): boolean {
    if (this.sent - this.taken >= this.queueLimit) {
      this.dropped++;
      return false;
    }
    this.sent++;
    return true;
  }
  onTaken(message: unknown): void {
    const { count } = message as Taken;
    if (Number.isSafeInteger(count) && count >= 0) this.taken = Math.max(this.taken, count);
  }
}

/** A consumer's Worker host, which reports its count of events at each multiple of its batch. */
class Consumer {
  received = 0;
  readonly batch: number;
  constructor(queueLimit: number) {
    this.batch = Math.max(1, Math.min(256, Math.floor(queueLimit / 4)));
  }
  /** Takes an event, and returns the `taken` that it reports then, if any. */
  take(): Taken | undefined {
    this.received++;
    return this.received % this.batch === 0 ? { t: "taken", count: this.received } : undefined;
  }
}

describe("LinkRelay", () => {
  test("counts and corrects at the relay that sends the link's events: the bridge for a need, the host for a port", () => {
    expect(new LinkRelay("bridge", "need").sendsEvents).toBe(true);
    expect(new LinkRelay("host", "port").sendsEvents).toBe(true);
    expect(new LinkRelay("bridge", "port").sendsEvents).toBe(false);
    expect(new LinkRelay("host", "need").sendsEvents).toBe(false);
    const passing = new LinkRelay("host", "need");
    const taken = { t: "taken", count: 3 };
    passing.sent({ t: "event", event: "e" });
    expect(passing.back(taken)).toBe(taken);
  });

  test("posts its last count plus its drops at each drop, and in place of each valid count", () => {
    const relay = new LinkRelay("bridge", "need");
    expect(relay.dropped()).toEqual({ t: "taken", count: 1 });
    relay.sent({ t: "event", event: "e" });
    relay.sent({ t: "event", event: "e" });
    relay.sent({ t: "result", id: 1, ok: true });
    expect(relay.back({ t: "taken", count: 2 })).toEqual({ t: "taken", count: 3 });
    expect(relay.dropped()).toEqual({ t: "taken", count: 4 });
    // A count above the events that the relay sent counts as all of them.
    expect(relay.back({ t: "taken", count: 9, extra: true })).toEqual({
      t: "taken",
      count: 4,
      extra: true,
    });
    // The newest valid count, even a lower one.
    expect(relay.back({ t: "taken", count: 1 })).toEqual({ t: "taken", count: 3 });
  });

  test("passes a taken of a valid count as it came while it has dropped nothing", () => {
    const relay = new LinkRelay("host", "port");
    for (let index = 0; index < 3; index++) relay.sent({ t: "event", event: "e" });
    const taken = { t: "taken", count: 2 };
    expect(relay.back(taken)).toBe(taken);
  });

  test("passes a taken whose count isn't valid as it came, for the provider's host to drop", () => {
    const relay = new LinkRelay("bridge", "need");
    for (let index = 0; index < 3; index++) relay.sent({ t: "event", event: "e" });
    expect(relay.dropped()).toEqual({ t: "taken", count: 1 });
    expect(relay.back({ t: "taken", count: 2 })).toEqual({ t: "taken", count: 3 });
    for (const message of [
      { t: "taken", count: -1 },
      { t: "taken", count: 1.5 },
      { t: "taken", count: "3" },
      { t: "taken", count: Number.NaN },
      { t: "taken", count: 2 ** 53 },
      { t: "taken" },
      { t: "hold", token: 1 },
      null,
      "taken",
    ]) {
      expect(relay.back(message)).toBe(message);
    }
    // The relay's last count is still the newest valid one, 2.
    expect(relay.dropped()).toEqual({ t: "taken", count: 4 });
    expect(relay.back({ t: "taken", count: 3 })).toEqual({ t: "taken", count: 5 });
  });

  test("lets the event after a dropped one out with a queueLimit of 1", () => {
    const provider = new Provider(1);
    const consumer = new Consumer(1);
    const relay = new LinkRelay("bridge", "need");
    const delivered: number[] = [];
    // The first event can't cross, the second can.
    for (const [index, crosses] of [false, true].entries()) {
      expect(provider.emit()).toBe(true);
      if (!crosses) {
        provider.onTaken(relay.dropped());
        continue;
      }
      relay.sent({ t: "event", event: "e" });
      delivered.push(index);
      const taken = consumer.take();
      if (taken !== undefined) provider.onTaken(relay.back(taken));
    }
    expect(delivered).toEqual([1]);
    expect(provider.dropped).toBe(0);
    expect(provider.taken).toBe(2);
    expect(provider.emit()).toBe(true);
  });

  test("with a queueLimit of 4, lets at most 4 more out to a busy consumer after 10 drops", () => {
    const provider = new Provider(4);
    const relay = new LinkRelay("host", "port");
    for (let index = 0; index < 10; index++) {
      expect(provider.emit()).toBe(true);
      provider.onTaken(relay.dropped());
    }
    // The consumer's Worker is busy: it takes nothing of what the relay sends.
    let sentOn = 0;
    for (let index = 0; index < 10; index++) {
      if (!provider.emit()) continue;
      relay.sent({ t: "event", event: "e" });
      sentOn++;
    }
    expect(sentOn).toBe(4);
    expect(provider.dropped).toBe(6);
    // Once it takes them, the provider sends again.
    const consumer = new Consumer(4);
    for (let index = 0; index < 4; index++) {
      const taken = consumer.take();
      if (taken !== undefined) provider.onTaken(relay.back(taken));
    }
    expect(provider.taken).toBe(14);
    expect(provider.emit()).toBe(true);
  });

  test("adds up its corrections with the other relay's, with chassis devices at both ends", () => {
    const provider = new Provider(2);
    const host = new LinkRelay("host", "port");
    const bridge = new LinkRelay("bridge", "need");
    const consumer = new Consumer(2);
    // The provider's host drops one event; the consumer's bridge another; the third arrives.
    expect(provider.emit()).toBe(true);
    provider.onTaken(host.dropped());
    expect(provider.emit()).toBe(true);
    host.sent({ t: "event", event: "e" });
    // The consumer's bridge reports its drop toward the provider, through the provider's host.
    provider.onTaken(host.back(bridge.dropped()));
    expect(provider.emit()).toBe(true);
    host.sent({ t: "event", event: "e" });
    bridge.sent({ t: "event", event: "e" });
    const taken = consumer.take();
    expect(taken).toEqual({ t: "taken", count: 1 });
    provider.onTaken(host.back(bridge.back(taken)));
    expect(provider.taken).toBe(3);
    expect(provider.sent).toBe(3);
  });

  test("warns once for each kind of warning of the link", () => {
    const relay = new LinkRelay("bridge", "need");
    expect(relay.once("event")).toBe(true);
    expect(relay.once("event")).toBe(false);
    expect(relay.once("from")).toBe(true);
    expect(relay.once("to")).toBe(true);
    expect(relay.once("from")).toBe(false);
  });
});

describe("the relays' warnings", () => {
  test("have the receivers' texts, with the relay in their data", () => {
    expect(malformedFrom("memkv", "bridge")).toEqual({
      op: "log",
      level: "warn",
      message: "dropped a malformed message from memkv",
      data: '{"from":"memkv","relay":"bridge"}',
    });
    expect(malformedDeviceData("host")).toEqual({
      op: "log",
      level: "warn",
      message: "dropped a malformed message that the device sent on its data channel",
      data: '{"relay":"host"}',
    });
    expect(malformedRackData("bridge")).toEqual({
      op: "log",
      level: "error",
      message: "dropped a malformed message that the rack sent on the device's data channel",
      data: '{"relay":"bridge"}',
    });
    for (const side of ["bridge", "host"] as const) {
      expect(forgedControl(side)).toEqual({
        op: "log",
        level: "warn",
        message: "dropped a message on the device's control port that its Worker host doesn't send",
        data: `{"relay":"${side}"}`,
      });
    }
  });

  test("word the drops that no receiver warns of, with the relay in their data", () => {
    // A message that the relay's own device sent on a link, which its receiver never sees.
    expect(malformedTo("memkv", "host")).toEqual({
      op: "log",
      level: "warn",
      message: "dropped a malformed message that the device sent to memkv",
      data: '{"to":"memkv","relay":"host"}',
    });
    // A message of the rack's toward the device's control port, which the Worker host trusts, in
    // the words of the warning for the data channel in the same direction.
    expect(malformedRackControl()).toEqual({
      op: "log",
      level: "error",
      message: "dropped a malformed message that the rack sent on the device's control port",
      data: '{"relay":"bridge"}',
    });
  });

  test("name a dropped event and the device at the link's other end", () => {
    expect(droppedEvent("changed", "memkv", "bridge")).toEqual({
      op: "log",
      level: "warn",
      message: "dropped event changed from memkv: it can't cross a process",
      data: '{"event":"changed","from":"memkv"}',
    });
    expect(droppedEvent("changed", "orders", "host")).toEqual({
      op: "log",
      level: "warn",
      message: "dropped event changed to orders: it can't cross a process",
      data: '{"event":"changed","to":"orders"}',
    });
  });

  test("write their data as JSON text, which the main thread's check of a log notice takes", () => {
    const warnings = [
      malformedFrom("memkv", "bridge"),
      malformedTo("memkv", "host"),
      malformedDeviceData("host"),
      malformedRackData("bridge"),
      forgedControl("bridge"),
      forgedControl("host"),
      malformedRackControl(),
      droppedEvent("changed", "memkv", "bridge"),
      droppedEvent("changed", "orders", "host"),
    ];
    for (const warning of warnings) {
      expect(typeof warning.data).toBe("string");
      expect(isControlNotice(warning)).toBe(true);
    }
    // An event's name is text that device code chooses, of any length. The relay cuts each name
    // to 1,024 characters, so a long name of letters keeps the data, cut. JSON writes a control
    // character in 6, so a warning's data can still pass the bound of log data: the relay cuts it
    // then, as the Worker host cuts a device's, and the check still takes the warning.
    // @decision .agents/decisions/261212_081412-strings-across-a-process.md#log-notices-and-the-relays-own-entries
    const long = droppedEvent("e".repeat(LOG_DATA_MAX), "memkv", "host");
    expect(long.data).toBe(JSON.stringify({ event: `${"e".repeat(1_023)}…`, to: "memkv" }));
    expect(isControlNotice(long)).toBe(true);
    const escaped = droppedEvent("\u0001".repeat(LOG_DATA_MAX), "memkv", "host");
    expect(escaped.data).toBeUndefined();
    expect(escaped.cut).toBe(true);
    expect(isControlNotice(escaped)).toBe(true);
  });

  // @decision .agents/decisions/261212_081412-strings-across-a-process.md#log-notices-and-the-relays-own-entries
  test("hold each name, an event's or a device's, cut to 1,024 characters, at the bridge and at the host", () => {
    /** A name of more than 1,024 characters of `fill`, as the warnings hold it. */
    const cut = (fill: string): string => `${fill.repeat(1_023)}…`;
    const data = (warning: { data?: string }): unknown => JSON.parse(warning.data as string);
    for (const length of [1_025, 1_000_000]) {
      const event = "e".repeat(length);
      const device = "d".repeat(length);
      const bridge = droppedEvent(event, device, "bridge");
      expect(bridge.message).toBe(
        `dropped event ${cut("e")} from ${cut("d")}: it can't cross a process`,
      );
      expect(bridge.message).toHaveLength(2_094);
      expect(data(bridge)).toEqual({ event: cut("e"), from: cut("d") });
      const host = droppedEvent(event, device, "host");
      expect(host.message).toBe(
        `dropped event ${cut("e")} to ${cut("d")}: it can't cross a process`,
      );
      expect(host.message).toHaveLength(2_092);
      expect(data(host)).toEqual({ event: cut("e"), to: cut("d") });
      for (const side of ["bridge", "host"] as const) {
        const from = malformedFrom(device, side);
        expect(from.message).toBe(`dropped a malformed message from ${cut("d")}`);
        expect(from.message).toHaveLength(1_057);
        expect(data(from)).toEqual({ from: cut("d"), relay: side });
        const to = malformedTo(device, side);
        expect(to.message).toBe(`dropped a malformed message that the device sent to ${cut("d")}`);
        expect(to.message).toHaveLength(1_076);
        expect(data(to)).toEqual({ to: cut("d"), relay: side });
        for (const warning of [from, to, droppedEvent(event, device, side)]) {
          expect(warning.message.length).toBeLessThanOrEqual(2_094);
          expect(isControlNotice(warning)).toBe(true);
        }
      }
    }
    // A name of 1,024 characters stays whole.
    const event = "e".repeat(1_024);
    const device = "d".repeat(1_024);
    for (const side of ["bridge", "host"] as const) {
      const dropped = droppedEvent(event, device, side);
      expect(dropped.message).toContain(` ${event} `);
      expect(dropped.message).toContain(` ${device}: `);
      expect(data(dropped)).toEqual(
        side === "bridge" ? { event, from: device } : { event, to: device },
      );
      expect(malformedFrom(device, side).message).toBe(
        `dropped a malformed message from ${device}`,
      );
      expect(data(malformedTo(device, side))).toEqual({ to: device, relay: side });
    }
    // A name whose 1,023rd and 1,024th characters are the two halves of a character outside the
    // Basic Multilingual Plane keeps its first 1,022 and `…`, so that the cut doesn't split them.
    const paired = (fill: string): string => `${fill.repeat(1_022)}😀${fill.repeat(10)}`;
    const halved = (fill: string): string => `${fill.repeat(1_022)}…`;
    for (const side of ["bridge", "host"] as const) {
      const dropped = droppedEvent(paired("e"), paired("d"), side);
      const other = side === "bridge" ? "from" : "to";
      expect(dropped.message).toBe(
        `dropped event ${halved("e")} ${other} ${halved("d")}: it can't cross a process`,
      );
      expect(data(dropped)).toEqual({ event: halved("e"), [other]: halved("d") });
      const from = malformedFrom(paired("d"), side);
      expect(from.message).toBe(`dropped a malformed message from ${halved("d")}`);
      expect(data(from)).toEqual({ from: halved("d"), relay: side });
      const to = malformedTo(paired("d"), side);
      expect(to.message).toBe(`dropped a malformed message that the device sent to ${halved("d")}`);
      expect(data(to)).toEqual({ to: halved("d"), relay: side });
    }
  });

  // A device declares its name and the events of its connectors with no bound on their length.
  // Each relay cuts each name to 1,024 characters, its first 1,023 and `…`, before it joins the
  // name into the warning's message and puts it into the warning's data, so that the message stays
  // far within the bound of a log entry's message, and the data keeps the name, cut.
  // @decision .agents/decisions/261212_044259-log-entry-bounds.md#the-chassis-form
  // @decision .agents/decisions/261212_081412-strings-across-a-process.md#log-notices-and-the-relays-own-entries
  test("that name a device or an event of 20,000 characters hold each name cut to 1,024 characters, and pass the main thread's check", () => {
    const name = "n".repeat(20_000);
    const cut = `${"n".repeat(1_023)}…`;
    for (const side of ["bridge", "host"] as const) {
      const other = side === "bridge" ? "from" : "to";
      for (const [warning, message, data] of [
        [
          malformedFrom(name, side),
          `dropped a malformed message from ${cut}`,
          { from: cut, relay: side },
        ],
        [
          malformedTo(name, side),
          `dropped a malformed message that the device sent to ${cut}`,
          { to: cut, relay: side },
        ],
        [
          droppedEvent(name, "memkv", side),
          `dropped event ${cut} ${other} memkv: it can't cross a process`,
          { event: cut, [other]: "memkv" },
        ],
        [
          droppedEvent("changed", name, side),
          `dropped event changed ${other} ${cut}: it can't cross a process`,
          { event: "changed", [other]: cut },
        ],
      ] as const) {
        // The lengths first, then the texts compared as a boolean: a failed toBe() of a warning
        // that held a whole name would print its 20,000 characters.
        expect(warning.message.length).toBe(message.length);
        expect(warning.message === message).toBe(true);
        expect(JSON.parse(warning.data ?? "null")).toEqual(data);
        expect(warning.cut).toBeUndefined();
        expect(isControlNotice(warning)).toBe(true);
      }
    }
  });

  // @decision .agents/decisions/261212_044259-log-entry-bounds.md#the-chassis-form
  test("cut a message of 20,000 characters to 16,384, the last …, as the Worker host cuts its own", () => {
    const entry = relayEntry("warn", "m".repeat(20_000), { relay: "host" });
    expect(entry.message.length).toBe(16_384);
    // Compared as a boolean: a failed toBe() of a text of 16,384 characters prints it whole.
    expect(entry.message === `${"m".repeat(16_383)}…`).toBe(true);
    expect(entry.data).toBe('{"relay":"host"}');
    expect(isControlNotice(entry)).toBe(true);
    const whole = relayEntry("error", "m".repeat(16_384), { relay: "bridge" });
    expect(whole.message === "m".repeat(16_384)).toBe(true);
  });
});
