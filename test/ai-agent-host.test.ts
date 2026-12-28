/**
 * Tests of the agent host and of ai-agent/v1 in a rack: a run whose model is a chat client of the
 * AI device, with tools from a device's commands, its calls, a run that goes on across a hot swap
 * of its device without running in two instances, and a wait that a swap ends.
 *
 * @decision .agents/decisions/261128_071210-ai-agent-loop.md#the-connector
 * @decision .agents/decisions/261128_071210-ai-agent-loop.md#tests
 * @decision .agents/decisions/261225_232340-agent-host-while-it-stops.md#tests
 * @decision .agents/decisions/261203_231022-ai-vendors.md#clients-the-settings-that-a-caller-holds
 */
import { afterAll, beforeAll, describe, expect, jest, test } from "bun:test";
import { slot } from "racku";
import {
  type AgentDefinition,
  type AgentEvent,
  type AgentHost,
  type AgentHostOptions,
  type AgentResult,
  type AgentState,
  type AgentStore,
  type AgentTool,
  agent,
  agentHost,
  aiDevice,
  type ChatMessage,
  type ChatModel,
  type ChatResponse,
} from "racku/ai";
import { memkv } from "racku/std";
import { errorOf, useRacks, waitFor } from "./fixtures/app.ts";

let upstream: ReturnType<typeof Bun.serve>;
const bodies: Record<string, unknown>[] = [];
let aborted = 0;
let hold = false;
const held: (() => void)[] = [];

const message = (content: unknown[], stop: string) => ({
  id: `msg_${bodies.length}`,
  type: "message",
  role: "assistant",
  model: "fake",
  content,
  stop_reason: stop,
  stop_sequence: null,
  usage: { input_tokens: 10, output_tokens: 5 },
});

beforeAll(() => {
  upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const body = (await request.json()) as {
        messages: { role: string; content: { type: string }[] | string }[];
      };
      bodies.push(body);
      request.signal.addEventListener("abort", () => aborted++);
      const last = body.messages.at(-1);
      const answered =
        Array.isArray(last?.content) && last.content.some((part) => part.type === "tool_result");
      if (answered)
        return Response.json(message([{ type: "text", text: "It is noon." }], "end_turn"));
      if (hold) await new Promise<void>((resolve) => held.push(resolve));
      return Response.json(
        message([{ type: "tool_use", id: "toolu_1", name: "clock_now", input: {} }], "tool_use"),
      );
    },
  });
});
afterAll(() => upstream.stop(true));

const startRack = useRacks();

function assistant(mode: "hot" | "cold" = "hot") {
  return startRack(
    {
      slots: {
        1: aiDevice(),
        2: memkv(),
        3: slot("./devices/ai-clock.ts"),
        4: slot(`./devices/ai-agent${mode === "cold" ? "-cold" : ""}.ts`, {
          name: "ai-agent",
          config: { url: upstream.url.origin, stopTimeout: 300 },
        }),
        5: slot("./devices/ai-agent-reader.ts", { name: "reader" }),
      },
    },
    { faultInjection: true },
  );
}

// @doc docs/reference/ai.md#the-agent-connector
// @doc docs/guides/ai.md#an-agent
describe("the agent host", () => {
  test("a run uses the provider and the commands of other devices, and the host answers its calls", async () => {
    hold = false;
    const { running } = await assistant();
    const info = (await running.call("ai-agent.agent", "start", { input: "What time is it?" })) as {
      id: string;
      status: string;
    };
    expect(info.status).toBe("running");
    const result = (await running.call(
      "ai-agent.agent",
      "wait",
      { id: info.id },
      { timeout: 10_000 },
    )) as AgentResult;
    expect(result.status).toBe("done");
    expect(result.text).toBe("It is noon.");
    const toolResult = result.state.messages[2]?.content[0] as { content: { text: string }[] };
    expect(toolResult.content[0]?.text).toBe("2026-11-28T12:00:00Z");
    // A wait for a run that has ended answers from its state, with the same text.
    const again = (await running.call("ai-agent.agent", "wait", { id: info.id })) as AgentResult;
    expect(again).toMatchObject({ status: "done", text: "It is noon." });
    const state = (await running.call("ai-agent.agent", "get", { id: info.id })) as AgentState;
    expect(state.status).toBe("done");
    const list = (await running.call("ai-agent.agent", "list", undefined)) as { id: string }[];
    expect(list.map((item) => item.id)).toContain(info.id);
    const unknown = await errorOf(running.call("ai-agent.agent", "get", { id: "nope" }));
    expect(unknown.code).toBe("AI_AGENT");
    expect((unknown.data as { reason: string }).reason).toBe("unknown_run");
    const taken = await errorOf(
      running.call("ai-agent.agent", "start", { input: "again", id: info.id }),
    );
    expect((taken.data as { reason: string }).reason).toBe("exists");
  });

  test("a run goes on across a hot swap of its device, and never runs in two instances", async () => {
    hold = true;
    const { running } = await assistant();
    const before = bodies.length;
    const abortedBefore = aborted;
    const info = (await running.call("ai-agent.agent", "start", { input: "What time is it?" })) as {
      id: string;
    };
    await waitFor(() => (bodies.length > before ? true : undefined), 5_000);
    // A wait under way when the device is replaced ends with the host's "stopped".
    const waiting = errorOf(
      running.call("ai-agent.agent", "wait", { id: info.id }, { timeout: 10_000 }),
    );
    hold = false;
    // The old instance interrupts its run, whose model call is aborted; the new one goes on.
    await running.swap("ai-agent");
    const stopped = await waiting;
    expect((stopped.data as { reason?: string }).reason).toBe("stopped");
    await waitFor(() => (aborted > abortedBefore ? true : undefined), 5_000);
    const result = (await running.call(
      "ai-agent.agent",
      "wait",
      { id: info.id },
      { timeout: 10_000 },
    )) as AgentResult;
    expect(result.status).toBe("done");
    expect(result.text).toBe("It is noon.");
    for (const release of held.splice(0)) release();
  });

  test("a run goes on, and does its work once, after a swap that fails before or after the new instance went on with it, hot and cold, and after a crash", async () => {
    for (const mode of ["hot", "cold"] as const) {
      const { running } = await assistant(mode);
      const read = (id: string) =>
        running.call("reader.commands", "run", { name: "read", input: { id } });
      for (const fault of ["broken", "late", "crash"] as const) {
        hold = true;
        const before = bodies.length;
        const { id } = (await running.call("ai-agent.agent", "start", {
          input: "What time is it?",
        })) as { id: string };
        await waitFor(() => bodies.length > before);
        hold = false;
        if (fault === "crash") {
          await running.injectFault("ai-agent", "crash");
        } else {
          const failed = await errorOf(running.swap("ai-agent", `./devices/ai-agent-${fault}.ts`));
          expect(failed.message).toContain("this version");
        }
        const result = await waitFor(async () => {
          try {
            return (await running.call("ai-agent.agent", "wait", { id })) as AgentResult;
          } catch {
            // The device is still down.
          }
        });
        expect(result).toMatchObject({ status: "done", text: "It is noon." });
        // The call that the stop, or the crash, cut off, then one that asks for the tool, and one
        // that gets its result: none of them comes twice.
        expect([mode, fault, bodies.length - before]).toEqual([mode, fault, 3]);
        const rest = ["message", "tool_start", "tool_end", "message", "message", "end done"];
        const numbered = (from: number) => rest.map((type, index) => `${from + index} ${type}`);
        // What the instance of a swap that failed had emitted reached nobody, so the readers of a
        // run that ended there hear no end.
        if (fault === "broken")
          expect(await read(id)).toEqual(["1 start", "2 start", ...numbered(3)]);
        if (fault === "late") expect(await read(id)).toEqual(["1 start"]);
        if (fault === "crash")
          expect(await read(id)).toEqual(["1 start", "1 start", ...numbered(2)]);
        for (const release of held.splice(0)) release();
      }
    }
  });
});

const say = (text: string) =>
  ({
    model: "m",
    choices: [{ content: [{ type: "text", text }], stopReason: "end" }],
  }) as ChatResponse;
const calls = (...names: string[]) =>
  ({
    model: "m",
    choices: [
      {
        content: names.map((name) => ({ type: "tool_call", id: name, name, input: "{}" })),
        stopReason: "tool_calls",
      },
    ],
  }) as ChatResponse;

/**
 * Hosts of one agent, such as those of a device's instances, whose model answers a run when the
 * test gives the answer, by the text of the run's first message, and whose tools are `look`, which
 * runs at once, and `pay`, which waits for an approval.
 */
function hosts(definition: Partial<AgentDefinition> = {}) {
  const asked = new Map<string, (answer: ChatResponse) => void>();
  const model: ChatModel = {
    complete: ({ messages }, { signal }) =>
      new Promise((resolve, reject) => {
        const part = (messages as ChatMessage[])[0]?.content[0];
        const id = part?.type === "text" ? part.text : "";
        asked.set(id, resolve);
        signal.addEventListener("abort", () => {
          asked.delete(id);
          reject(new Error("aborted"));
        });
      }),
  };
  const ran: string[] = [];
  const run = (name: string) => () => {
    ran.push(name);
    return "ok";
  };
  const tools: AgentTool[] = [
    { name: "look", run: run("look") },
    { name: "pay", approval: true, run: run("pay") },
  ];
  const logged: unknown[] = [];
  const heard: { id: string; line: string }[] = [];
  const began: { id: string; line: string }[] = [];
  const make = (options: AgentHostOptions = {}, changes: Partial<AgentDefinition> = {}) =>
    agentHost(agent({ model, tools, limits: { retries: [] }, ...definition, ...changes }), {
      emit: ({ id, seq, event }) => {
        const status = event.type === "end" ? ` ${event.status}` : "";
        heard.push({ id, line: `${seq} ${event.type}${status}` });
        if (event.type === "start") began.push({ id, line: `${seq} step ${event.step}` });
      },
      log: (message, data) => void logged.push([message, data]),
      ...options,
    });
  return {
    make,
    /** The host of the next instance, which goes on from the snapshot of the one before. */
    async next(before: AgentHost, options: AgentHostOptions = {}) {
      const host = make(options);
      host.restore(structuredClone(before.snapshot()));
      await host.start();
      return host;
    },
    asked: (id: string) => waitFor(() => asked.has(id)),
    /** Loses the answer that a run waits for, as a crash does. */
    async lose(id: string) {
      await waitFor(() => asked.delete(id));
    },
    async answer(id: string, answer: ChatResponse) {
      const give = await waitFor(() => asked.get(id));
      asked.delete(id);
      give(answer);
    },
    /** The tools that ran, in order. */
    ran,
    /** What the hosts logged. */
    logged,
    /** The events that the readers of a run got, from every host. */
    events: (id: string) => heard.filter((event) => event.id === id).map((event) => event.line),
    /** The number and the step of each `start` of a run, from every host. */
    starts: (id: string) => began.filter((event) => event.id === id).map((event) => event.line),
  };
}

/** A store in memory, whose calls first do what the test gives for them. */
function memory(
  first: { get?(): unknown; set?(id: string, state: AgentState): unknown; list?(): unknown } = {},
) {
  const kept = new Map<string, AgentState>();
  const store: AgentStore = {
    get: async (id) => {
      await first.get?.();
      return kept.get(id);
    },
    set: async (id, state) => {
      const copy = structuredClone(state);
      await first.set?.(id, state);
      kept.set(id, copy);
    },
    delete: (id) => void kept.delete(id),
    list: async () => {
      await first.list?.();
      return [...kept.keys()];
    },
  };
  return { kept, store };
}

const wait = (host: AgentHost, id: string, signal = new AbortController().signal) =>
  host.port.wait({ id }, { signal });
const reasonOf = async (call: Promise<unknown>) =>
  ((await errorOf(call)).data as { reason?: string } | undefined)?.reason;
const listOf = async (host: AgentHost) =>
  (await host.port.list(undefined)).map((run) => `${run.id} ${run.status}`).sort();
const INTERRUPTED = "the agent host interrupted runs that didn't pause within its stopTimeout";

// @doc docs/reference/ai.md#the-agent-connector
describe("the agent host while its device is replaced", () => {
  test("a stop answers the waits of the runs that end in it, and holds the others: the next host goes on with them, and their readers see one run", async () => {
    const own: string[] = [];
    const onEvent = (event: AgentEvent) =>
      void (event.type === "end" && own.push(`${event.type} ${event.status}`));
    const { make, next, asked, answer, ran, events } = hosts({ hooks: { onEvent } });
    const one = make();
    await one.start();
    for (const id of ["ends", "looks"]) await one.port.start({ id, input: id });
    const ends = wait(one, "ends");
    const looks = reasonOf(wait(one, "looks"));
    await Promise.all([asked("ends"), asked("looks")]);
    const stopping = one.stop();
    await answer("ends", say("bye"));
    await answer("looks", calls("look"));
    await stopping;
    expect(await ends).toMatchObject({ status: "done", text: "bye" });
    expect(await looks).toBe("stopped");
    expect(ran).toEqual([]);
    // The agent's own hooks hear that its run stops; the readers of its events don't.
    expect(own.sort()).toEqual(["end done", "end paused"]);

    const two = await next(one);
    const done = wait(two, "looks");
    await answer("looks", say("found it"));
    expect(await done).toMatchObject({ status: "done", text: "found it" });
    expect(ran).toEqual(["look"]);
    expect(events("ends")).toEqual(["1 start", "2 message", "3 end done"]);
    expect(events("looks")).toEqual([
      "1 start",
      "2 message",
      "3 start",
      "4 tool_start",
      "5 tool_end",
      "6 message",
      "7 message",
      "8 end done",
    ]);
  });

  test("a stopped host refuses calls after a pause, during the stop and after it, so that one that asks again at once leaves it the time to stop", async () => {
    const { make, asked, answer } = hosts();
    const { port, ...host } = make();
    await host.start();
    for (const id of ["looks", "slow"]) await port.start({ id, input: id });
    await Promise.all([asked("looks"), asked("slow")]);
    const stopping = host.stop();
    await answer("looks", calls("look"));
    await waitFor(async () => (await port.get({ id: "looks" })).held);
    const { signal } = new AbortController();
    const refused = [
      () => port.start({ input: "more" }),
      () => port.resume({ id: "looks" }),
      () => port.wait({ id: "looks" }, { signal }),
      () => port.pause({ id: "looks" }),
      () => port.cancel({ id: "looks" }),
    ].map((call) => async () => {
      const at = performance.now();
      const reason = await reasonOf(call());
      const took = performance.now() - at;
      return [reason, took > 90 && took < 1_500];
    });
    for (const over of [false, true]) {
      if (over) {
        await answer("slow", say("late"));
        await stopping;
      }
      const reasons = await Promise.all(refused.map((call) => call()));
      expect(reasons).toEqual(refused.map(() => ["stopped", true]));
    }
    expect(await listOf({ port } as AgentHost)).toEqual(["looks paused", "slow done"]);
  });

  test("a run that its caller pauses, or whose calls all wait for an approval, is paused, not held, while the host stops; an approved call beside one that waits runs in the next host first", async () => {
    const { make, next, asked, answer, ran, events } = hosts();
    const one = make();
    await one.start();
    const ids = ["paused", "pays", "both"];
    for (const id of ids) await one.port.start({ id, input: id });
    await Promise.all(ids.map(asked));
    const stopping = one.stop();
    await one.port.pause({ id: "paused", reason: "lunch" });
    await answer("paused", calls("look"));
    await answer("pays", calls("pay"));
    await answer("both", calls("look", "pay"));
    await stopping;
    const state = async (id: string) => {
      const { status, held, pause } = await one.port.get({ id });
      return [status, held === true, pause?.reason];
    };
    expect(await state("paused")).toEqual(["paused", false, "lunch"]);
    expect(await state("pays")).toEqual(["paused", false, "pay waits for an approval"]);
    expect(await state("both")).toEqual(["paused", true, "host stopped"]);

    const two = await next(one);
    expect(await wait(two, "both")).toMatchObject({
      status: "paused",
      pending: [{ id: "pay", status: "approval" }],
    });
    expect(ran).toEqual(["look"]);
    expect(events("paused")).toEqual(["1 start", "2 message", "3 pause", "4 end paused"]);
    expect(events("pays")).toEqual(["1 start", "2 message", "3 pause", "4 end paused"]);
    expect(events("both")).toEqual([
      "1 start",
      "2 message",
      "3 start",
      "4 tool_start",
      "5 tool_end",
      "6 pause",
      "7 end paused",
    ]);
  });

  test("a cancel ends a run that the host is holding, and one that waits for an approval; the next host takes one that comes later", async () => {
    const { make, next, asked, answer, events } = hosts();
    const one = make();
    await one.start();
    const ids = ["cut", "looks", "pays"];
    for (const id of ids) await one.port.start({ id, input: id });
    await answer("pays", calls("pay"));
    await wait(one, "pays");
    expect(await one.port.cancel({ id: "pays" })).toEqual({
      id: "pays",
      status: "cancelled",
      steps: 1,
      pending: [expect.objectContaining({ id: "pay", status: "approval" })],
    });
    expect(events("pays")).toEqual([
      "1 start",
      "2 message",
      "3 pause",
      "4 end paused",
      "5 end cancelled",
    ]);

    await Promise.all([asked("cut"), asked("looks")]);
    const cut = wait(one, "cut");
    const stopping = one.stop();
    await one.port.cancel({ id: "cut" });
    expect((await cut).status).toBe("cancelled");
    await answer("looks", calls("look"));
    await stopping;

    const two = await next(one);
    await asked("looks");
    await two.port.cancel({ id: "looks" });
    expect((await wait(two, "looks")).status).toBe("cancelled");
    expect(await listOf(two)).toEqual(["cut cancelled", "looks cancelled", "pays cancelled"]);
  });

  test("runs that don't pause within stopTimeout are interrupted, which the log says with the first ten ids, and their models are asked again", async () => {
    const { make, next, asked, answer, logged, events } = hosts();
    const one = make({ stopTimeout: 20 });
    await one.start();
    const ids = Array.from({ length: 12 }, (_, index) => `slow${index}`);
    for (const id of ids) await one.port.start({ id, input: id });
    await Promise.all(ids.map(asked));
    await one.stop();
    expect(logged).toEqual([[INTERRUPTED, { stopTimeout: 20, count: 12, runs: ids.slice(0, 10) }]]);
    const two = await next(one);
    await answer("slow0", say("at last"));
    expect(await wait(two, "slow0")).toMatchObject({ status: "done", text: "at last" });
    expect(events("slow0")).toEqual(["1 start", "2 start", "3 message", "4 end done"]);
  });

  test("a run that only writes its last state as stopTimeout passes isn't interrupted, and ends", async () => {
    let write = () => {};
    const { store } = memory({
      set: (_id, state) =>
        state.status === "done" ? new Promise<void>((resolve) => (write = resolve)) : undefined,
    });
    const { make, answer, logged } = hosts();
    const host = make({ store, stopTimeout: 20 });
    await host.start();
    await host.port.start({ id: "ends", input: "ends" });
    const ends = wait(host, "ends");
    await answer("ends", say("bye"));
    const stopping = host.stop();
    setTimeout(() => write(), 30);
    await stopping;
    expect(await ends).toMatchObject({ status: "done", text: "bye" });
    expect((await ends).error).toBeUndefined();
    expect(logged).toEqual([]);
  });

  test("a stop waits up to 5 s more than its stopTimeout for the store, and the next host goes on from the snapshot of one that never answered", async () => {
    let stuck = false;
    const { store } = memory({ set: () => (stuck ? new Promise(() => {}) : undefined) });
    const { make, next, asked, answer, logged } = hosts();
    const one = make({ store, stopTimeout: 50 });
    await one.start();
    await one.port.start({ id: "slow", input: "slow" });
    await asked("slow");
    stuck = true;
    const settle = async () => {
      for (let turn = 0; turn < 100; turn++) await Promise.resolve();
    };
    let over = false;
    jest.useFakeTimers();
    try {
      const stopping = one.stop().then(() => (over = true));
      jest.advanceTimersByTime(50);
      await settle();
      expect(logged).toEqual([[INTERRUPTED, { stopTimeout: 50, count: 1, runs: ["slow"] }]]);
      jest.advanceTimersByTime(4_999);
      await settle();
      expect(over).toBe(false);
      jest.advanceTimersByTime(1);
      await stopping;
    } finally {
      jest.useRealTimers();
    }
    const left = "the agent host stopped before the last states of runs were written";
    expect(logged[1]).toEqual([left, { count: 1, runs: ["slow"] }]);
    const two = await next(one, { store: memory().store });
    await answer("slow", say("at last"));
    expect((await wait(two, "slow")).status).toBe("done");
  });

  test("as a stop gives up on the store, those who wait for its runs, and their readers, hear what became of these; the next host has the same", async () => {
    // It takes the states of runs that go on, but never answers for a last one.
    const { store } = memory({
      set: (_id, { status }) => (status === "running" ? undefined : new Promise(() => {})),
    });
    const { make, next, asked, answer, events, ran } = hosts();
    const one = make({ store });
    await one.start();
    const ids = ["ends", "pays", "looks"];
    for (const id of ids) await one.port.start({ id, input: id });
    await Promise.all(ids.map(asked));
    const heard: Record<string, string> = {};
    for (const id of ids)
      void wait(one, id).then(
        ({ status }) => (heard[id] = status),
        ({ data }) => (heard[id] = data.reason),
      );
    const settle = async () => {
      for (let turn = 0; turn < 100; turn++) await Promise.resolve();
    };
    jest.useFakeTimers();
    try {
      const stopping = one.stop();
      await answer("ends", say("bye"));
      await answer("pays", calls("pay"));
      await answer("looks", calls("look"));
      await settle();
      jest.advanceTimersByTime(10_000);
      await settle();
      jest.advanceTimersByTime(4_999);
      await settle();
      expect(heard).toEqual({});
      jest.advanceTimersByTime(1);
      await stopping;
    } finally {
      jest.useRealTimers();
    }
    expect(heard).toEqual({ ends: "done", pays: "paused", looks: "stopped" });
    expect(events("ends")).toEqual(["1 start", "2 message", "3 end done"]);
    expect(events("pays")).toEqual(["1 start", "2 message", "3 pause", "4 end paused"]);
    expect(events("looks")).toEqual(["1 start", "2 message"]);
    // A call that comes later is refused, not lost.
    expect(await reasonOf(one.port.cancel({ id: "looks" }))).toBe("stopped");

    const two = await next(one, { store: memory().store });
    await answer("looks", say("found it"));
    expect((await wait(two, "looks")).status).toBe("done");
    expect(ran).toEqual(["look"]);
    expect(await listOf(two)).toEqual(["ends done", "looks done", "pays paused"]);
  });

  test("a run that ends as a stop gives up on the store is in the snapshot, whatever maxEnded and maxSnapshotBytes are, so that the next host doesn't go on with it", async () => {
    for (const bound of [{ maxEnded: 0 }, { maxSnapshotBytes: 1 }]) {
      const writes: (() => void)[] = [];
      const first: Parameters<typeof memory>[0] = {
        // From the result of its tool on, the states of the run wait until the test lets them in.
        set: (id, { messages }) => {
          if (id === "looks" && messages.length > 2)
            return new Promise<void>((resolve) => writes.push(resolve));
        },
      };
      const { kept, store } = memory(first);
      let removed = () => {};
      const slow: AgentStore = {
        ...store,
        delete: (id) => new Promise((resolve) => (removed = () => resolve(void kept.delete(id)))),
      };
      const { make, next, answer, events, ran } = hosts();
      const one = make({ store: slow, ...bound });
      await one.start();
      // With `maxEnded: 0`, this one gives way at once, and its removal lasts until after the stop.
      await one.port.start({ id: "ends", input: "ends" });
      await answer("ends", say("bye"));
      await wait(one, "ends");
      await one.port.start({ id: "looks", input: "looks" });
      const looks = wait(one, "looks");
      await answer("looks", calls("look"));
      await waitFor(() => writes.length === 1);
      await one.port.cancel({ id: "looks" });
      jest.useFakeTimers();
      try {
        const stopping = one.stop();
        for (const ms of [10_000, 5_000]) {
          for (let turn = 0; turn < 100; turn++) await Promise.resolve();
          jest.advanceTimersByTime(ms);
        }
        await stopping;
      } finally {
        jest.useRealTimers();
      }
      expect((await looks).status).toBe("cancelled");
      removed();
      writes.shift()?.();
      await waitFor(() => writes.length === 1);
      expect(kept.get("looks")?.status).toBe("running");
      const { states } = one.snapshot() as { states: AgentState[] };
      expect(states.map(({ id, status }) => `${id} ${status}`)).toEqual(["looks cancelled"]);

      delete first.set;
      const two = await next(one, { store, ...bound });
      await Bun.sleep(5);
      expect(ran).toEqual(["look"]);
      expect(events("looks").at(-1)).toEndWith("end cancelled");
      const left = "maxEnded" in bound ? [] : ["ends done", "looks cancelled"];
      expect(await listOf(two)).toEqual(left);
      expect(kept.size).toBe(left.length);
    }
  });

  test("a host that starts again after such a stop goes on with its runs, which wait for the store as before", async () => {
    const writes: (() => void)[] = [];
    const { store } = memory({
      set: (_id, { status }) =>
        status === "running" ? undefined : new Promise<void>((resolve) => writes.push(resolve)),
    });
    const { make, asked, answer } = hosts();
    const host = make({ store });
    await host.start();
    await host.port.start({ id: "looks", input: "looks" });
    await asked("looks");
    jest.useFakeTimers();
    try {
      const stopping = host.stop();
      await answer("looks", calls("look"));
      for (const ms of [10_000, 5_000]) {
        for (let turn = 0; turn < 100; turn++) await Promise.resolve();
        jest.advanceTimersByTime(ms);
      }
      await stopping;
    } finally {
      jest.useRealTimers();
    }
    writes.shift()?.();
    await host.start();
    let told = false;
    const ended = wait(host, "looks").finally(() => {
      told = true;
    });
    await answer("looks", say("found it"));
    await waitFor(() => writes.length === 1);
    await Bun.sleep(5);
    expect(told).toBe(false);
    writes.shift()?.();
    expect((await ended).status).toBe("done");
  });

  test("a held run whose last state its store refuses goes on from the snapshot, which the log says", async () => {
    const { kept, store } = memory({
      set: (_id, state) => {
        if (state.held) throw new Error("the disk is full");
      },
    });
    const { make, next, asked, answer, logged } = hosts();
    const one = make({ store });
    await one.start();
    await one.port.start({ id: "looks", input: "looks" });
    await asked("looks");
    const stopping = one.stop();
    await answer("looks", calls("look"));
    await stopping;
    const error = expect.objectContaining({
      message: "the hook onCheckpoint failed: the disk is full",
    });
    expect(logged).toEqual([
      ["the agent host couldn't write a run that it holds to its store", { run: "looks", error }],
    ]);
    expect(kept.get("looks")?.status).toBe("running");
    const two = await next(one, { store });
    await answer("looks", say("found it"));
    expect((await wait(two, "looks")).status).toBe("done");
  });

  test("a host that starts again goes on with the runs that its stop held, and with one that the stop still holds", async () => {
    const { make, asked, answer, ran } = hosts();
    const host = make();
    await host.start();
    for (const id of ["early", "late"]) await host.port.start({ id, input: id });
    await Promise.all([asked("early"), asked("late")]);
    const stopping = host.stop();
    await answer("early", calls("look"));
    await waitFor(async () => (await host.port.get({ id: "early" })).held);
    await host.start();
    await answer("late", calls("look"));
    for (const id of ["early", "late"]) {
      const done = wait(host, id).catch(() => wait(host, id));
      await answer(id, say("done"));
      expect((await done).status).toBe("done");
    }
    await stopping;
    expect(ran).toEqual(["look", "look"]);
  });

  test("a stop that comes while the host still reads its store holds: no run goes on", async () => {
    let listed = () => {};
    const { store } = memory({
      list: () => new Promise<void>((resolve) => (listed = resolve)),
    });
    const { make, asked, answer } = hosts();
    const one = make();
    await one.start();
    await one.port.start({ id: "looks", input: "looks" });
    await asked("looks");
    const stopped = one.stop();
    await answer("looks", calls("look"));
    await stopped;
    const two = make({ store });
    two.restore(one.snapshot());
    const starting = two.start();
    await two.stop();
    listed();
    await starting;
    expect((await two.port.get({ id: "looks" })).held).toBe(true);
    expect(await reasonOf(two.port.start({ input: "more" }))).toBe("stopped");
  });
});

// @doc docs/reference/ai.md#the-agent-connector
describe("the agent host and its store", () => {
  test("a host asks its store for its runs as it starts, and no more; it writes a run at each safe point, and lets one go that gives way", async () => {
    const { make, answer } = hosts();
    const { kept, store } = memory();
    const asked: string[] = [];
    const told = <T>(line: string, answer: T): T => {
      asked.push(line);
      return answer;
    };
    // Each method may answer at once, or with a promise.
    const host = make({
      maxEnded: 1,
      store: {
        get: (id) => told(`get ${id}`, store.get(id)),
        set: (id, state) => told(`set ${id} ${state.status}`, store.set(id, state)),
        delete: (id) => told(`delete ${id}`, store.delete(id)),
        list: () => told("list", [...kept.keys()]),
      },
    });
    const counts = { steps: 1, toolCalls: 0, continues: 0, usage: {} };
    kept.set("before", { version: 1, id: "before", status: "done", messages: [], ...counts });
    await host.start();
    expect(asked.splice(0)).toEqual(["list", "get before"]);
    await host.port.start({ id: "looks", input: "looks" });
    await answer("looks", calls("look"));
    await answer("looks", say("found it"));
    expect((await wait(host, "looks")).status).toBe("done");
    await waitFor(() => asked.includes("delete before"));
    // Its input, the answer, its call gated, begun, and done, the result, the last answer, its end.
    expect(asked).toEqual([
      ...Array(7).fill("set looks running"),
      "set looks done",
      "delete before",
    ]);
    await host.port.get({ id: "looks" });
    await wait(host, "looks");
    expect(asked).toHaveLength(9);
  });

  test("a store that refuses a state while its run is under way fails the run", async () => {
    const { make } = hosts();
    const { store } = memory({
      set: (_, state) => {
        if (state.status === "running") throw new Error("the disk is full");
      },
    });
    const host = make({ store });
    await host.start();
    await host.port.start({ id: "looks", input: "looks" });
    const { status, error } = await wait(host, "looks");
    expect(status).toBe("failed");
    expect(error).toMatchObject({ code: "AI_AGENT", data: { hook: "onCheckpoint" } });
    expect(error?.message).toContain("the disk is full");
  });

  test("a host that starts with an old snapshot takes what the store has got since: a tool's call doesn't run again, a run that began meanwhile goes on, and the numbers go on from the snapshot's", async () => {
    for (const again of ["the host of before", "one that gets its snapshot"]) {
      const { make, next, asked, answer, ran, starts } = hosts();
      const { store } = memory();
      const one = make({ store });
      await one.start();
      await one.port.start({ id: "looks", input: "looks" });
      await asked("looks");
      const stopping = one.stop();
      await answer("looks", calls("look"));
      await stopping;
      expect(ran).toEqual([]);
      // The new instance, which goes on with it, and begins another, until the rack takes it back.
      const two = await next(one, { store, stopTimeout: 10 });
      await two.port.start({ id: "new", input: "new" });
      await Promise.all([asked("looks"), asked("new")]);
      expect(ran).toEqual(["look"]);
      await two.stop();
      const three = again === "the host of before" ? one : await next(one, { store });
      if (three === one) await one.start();
      // Its readers heard 2 events of the first host, and none of the second. The number of the next
      // start doesn't show that those of the tool are missing.
      expect(starts("looks")).toEqual(["1 step 0", "3 step 1", "3 step 1"]);
      for (const id of ["looks", "new"]) {
        await answer(id, say(`${id} done`));
        expect(await wait(three, id)).toMatchObject({ status: "done", text: `${id} done` });
      }
      expect(ran).toEqual(["look"]);
    }
  });

  test("without a store, a host that starts again goes on from its own states: a tool's call of the instance between runs again, and a run that began there is gone", async () => {
    const { make, next, asked, answer, ran } = hosts();
    const one = make();
    await one.start();
    await one.port.start({ id: "looks", input: "looks" });
    await asked("looks");
    const stopping = one.stop();
    await answer("looks", calls("look"));
    await stopping;
    const two = await next(one, { stopTimeout: 10 });
    await two.port.start({ id: "new", input: "new" });
    await Promise.all([asked("looks"), asked("new")]);
    await two.stop();
    await one.start();
    await answer("looks", say("done"));
    expect((await wait(one, "looks")).status).toBe("done");
    expect(ran).toEqual(["look", "look"]);
    expect(await reasonOf(wait(one, "new"))).toBe("unknown_run");
  });

  test("a store that lacks runs of the snapshot, or has them as they were before, gets them as the host starts, those that wait for an approval too, so that a crash loses none; what it has isn't written again", async () => {
    const { make, next, asked, answer, lose } = hosts();
    const one = make();
    await one.start();
    for (const id of ["ends", "pays", "slow"]) await one.port.start({ id, input: id });
    await answer("ends", say("bye"));
    await answer("pays", calls("pay"));
    await asked("slow");
    const written: string[] = [];
    const { kept, store } = memory({ set: (id) => void written.push(id) });
    // A state of before, such as one of a time when the store refused the ones that followed.
    kept.set("pays", { ...(await one.port.get({ id: "pays" })), revision: 1, messages: [] });
    // One that doesn't fit gives way to the state that the host has of the run.
    kept.set("ends", { version: 9 } as unknown as AgentState);
    const stopping = one.stop();
    await answer("slow", calls("look"));
    await stopping;
    await next(one, { store });
    expect([...kept.keys()].sort()).toEqual(["ends", "pays", "slow"]);
    expect(kept.get("pays")?.messages.length).toBe(2);
    expect(kept.get("ends")?.status).toBe("done");
    await lose("slow");
    written.length = 0;
    const same = make({ store });
    same.restore({ version: 1, states: [kept.get("ends"), kept.get("pays")] });
    await same.start();
    expect(written.filter((id) => id !== "slow")).toEqual([]);
    await lose("slow");
    const three = make({ store });
    await three.start();
    expect(await listOf(three)).toEqual(["ends done", "pays paused", "slow running"]);
  });

  test("a host without a snapshot takes every run of its store: it goes on with those under way, lists those that wait, and keeps at most maxEnded of those that ended", async () => {
    const { make, answer, lose } = hosts();
    const { kept, store } = memory();
    const crashed = make({ store });
    await crashed.start();
    for (const id of ["a", "b", "c", "pays", "slow"]) {
      await crashed.port.start({ id, input: id });
      if (id === "slow") continue;
      await answer(id, id === "pays" ? calls("pay") : say("done"));
      await wait(crashed, id);
    }
    await lose("slow");
    const host = make({ store, maxEnded: 2 });
    await host.start();
    await waitFor(() => !kept.has("a"));
    expect(await listOf(host)).toEqual(["b done", "c done", "pays paused", "slow running"]);
    await answer("slow", say("done"));
    expect((await wait(host, "slow")).status).toBe("done");
    await waitFor(() => !kept.has("b"));
    expect([...kept.keys()].sort()).toEqual(["c", "pays", "slow"]);
  });

  test("a store that can't be read fails the start of a host without a snapshot; one with a snapshot goes on with that, which the log says", async () => {
    let down = false;
    const { store } = memory({
      list: () => {
        if (down) throw new Error("the store is down");
      },
    });
    const { make, next, asked, answer, logged } = hosts();
    const one = make({ store });
    await one.start();
    await one.port.start({ id: "looks", input: "looks" });
    await asked("looks");
    const stopping = one.stop();
    await answer("looks", calls("look"));
    await stopping;
    down = true;
    await expect(make({ store }).start()).rejects.toThrow("the store is down");
    const odd = make({ store });
    odd.restore({ version: 9 });
    await expect(odd.start()).rejects.toThrow("the store is down");
    expect(logged.splice(0)).toHaveLength(1);
    const two = await next(one, { store });
    await answer("looks", say("found it"));
    expect((await wait(two, "looks")).status).toBe("done");
    const left = "the agent host couldn't read its store, and goes on with the runs that it knows";
    expect(logged).toEqual([[left, { error: "the store is down" }]]);
  });

  test("a snapshot, or a stored state, in a shape that the host doesn't know is left out, which the log says, and no run takes the state's id", async () => {
    const { kept, store } = memory();
    const { make, answer, lose, logged, events } = hosts();
    kept.set("odd", { version: 9 } as unknown as AgentState);
    const list = async () => [...kept.keys(), "gone"];
    const host = make({ store: { ...store, list } });
    host.restore({ version: 9 });
    await host.start();
    expect(logged).toEqual([
      ["the agent host left out a snapshot in an unknown shape", undefined],
      ["the agent host left out stored states that don't fit", { count: 1, runs: ["odd"] }],
    ]);
    expect(await reasonOf(host.port.get({ id: "odd" }))).toBe("unknown_run");
    expect(await reasonOf(host.port.start({ id: "odd", input: "odd" }))).toBe("exists");
    expect(kept.has("odd")).toBe(true);
    await host.port.start({ id: "even", input: "even" });
    await answer("even", say("hi"));
    expect((await wait(host, "even")).status).toBe("done");
    // Once somebody has taken it out of the store, its id is free.
    kept.delete("odd");
    await host.stop();
    await host.start();
    expect((await host.port.start({ id: "odd", input: "odd" })).status).toBe("running");
    await lose("odd");
    const { states } = host.snapshot() as { states: AgentState[] };
    const other = make();
    other.restore({ version: 1, states, seq: { odd: "many" } });
    await other.start();
    await answer("odd", say("bye"));
    await wait(other, "odd");
    expect(events("odd").slice(-3)).toEqual(["1 start", "2 message", "3 end done"]);
  });

  test("a host that starts again leaves a run alone that is just ending", async () => {
    let written = () => {};
    const { kept, store } = memory();
    const set = async (id: string, state: AgentState) => {
      kept.set(id, state);
      if (state.status === "done") await new Promise<void>((resolve) => (written = resolve));
    };
    const { make, answer, events } = hosts();
    const host = make({ store: { ...store, set }, maxEnded: 0 });
    await host.start();
    await host.port.start({ id: "ends", input: "ends" });
    const ends = wait(host, "ends");
    await answer("ends", say("bye"));
    await waitFor(() => kept.get("ends")?.status === "done");
    await host.start();
    written();
    expect((await ends).status).toBe("done");
    await waitFor(() => kept.size === 0);
    expect(events("ends")).toEqual(["1 start", "2 message", "3 end done"]);
  });

  test("what befalls many runs at once is logged once, with how many they are and the first ten ids", async () => {
    const { make, answer, logged } = hosts();
    const one = make();
    await one.start();
    const ids = [..."abcdefghijkl"];
    for (const id of ids) {
      await one.port.start({ id, input: id });
      await answer(id, say("done"));
      await wait(one, id);
    }
    const full = () => {
      throw new Error("the disk is full");
    };
    const all = { count: 12, runs: ids.slice(0, 10) };
    const { kept, store } = memory({ set: full });
    const two = make({ store: { ...store, delete: full }, maxEnded: 1 });
    two.restore(one.snapshot());
    await two.start();
    await waitFor(() => logged.length === 2);
    const odd = ids.map((id) => ({ id, version: 9 }) as unknown as AgentState);
    for (const state of odd) kept.set(state.id, state);
    const three = make({ store });
    three.restore({ version: 1, states: odd });
    await three.start();
    const four = make({ maxSnapshotBytes: 1 });
    four.restore(one.snapshot());
    expect(four.snapshot()).toMatchObject({ states: [] });
    const error = "the disk is full";
    expect(logged).toEqual([
      ["the agent host couldn't write runs to its store as it started", { ...all, error }],
      ["the agent host couldn't delete ended runs from its store", { ...all, count: 11, error }],
      ["the agent host left out states of a snapshot that don't fit", all],
      ["the agent host left out stored states that don't fit", all],
      ["the agent host left the largest ended runs out of its snapshot", all],
    ]);
  });

  test("a run's writes reach the store in their order, so that a slow one doesn't bring back a run that was cancelled", async () => {
    let write = () => {};
    const { kept, store } = memory({
      set: (_id, { messages, status }) =>
        status === "running" && messages.length === 2
          ? new Promise<void>((resolve) => (write = resolve))
          : undefined,
    });
    const { make, answer } = hosts();
    const host = make({ store });
    await host.start();
    await host.port.start({ id: "looks", input: "looks" });
    await answer("looks", calls("look"));
    await waitFor(async () => (await host.port.get({ id: "looks" })).messages.length === 2);
    const cancelled = wait(host, "looks");
    await host.port.cancel({ id: "looks" });
    await Bun.sleep(5);
    write();
    expect((await cancelled).status).toBe("cancelled");
    await Bun.sleep(5);
    expect(kept.get("looks")?.status).toBe("cancelled");
  });

  test("what its caller asks while a run's last state is written still holds, each time: one that is held pauses, and then is cancelled", async () => {
    const writes: (() => void)[] = [];
    const written: string[] = [];
    const { kept, store } = memory({
      set: (_id, { status, held }) => {
        if (status === "running") return undefined;
        written.push(held ? "held" : status);
        return new Promise<void>((resolve) => writes.push(resolve));
      },
    });
    const { make, asked, answer } = hosts();
    const host = make({ store });
    await host.start();
    await host.port.start({ id: "looks", input: "looks" });
    await asked("looks");
    const ended = wait(host, "looks");
    const stopping = host.stop();
    await answer("looks", calls("look"));
    await waitFor(() => writes.length === 1);
    await host.port.pause({ id: "looks" });
    writes[0]?.();
    await waitFor(() => writes.length === 2);
    await host.port.cancel({ id: "looks" });
    writes[1]?.();
    await waitFor(() => writes.length === 3);
    writes[2]?.();
    await stopping;
    expect((await ended).status).toBe("cancelled");
    expect(written).toEqual(["held", "paused", "cancelled"]);
    expect(kept.get("looks")?.status).toBe("cancelled");
  });

  test("a run that gives way leaves the store once its last write is over, however long that takes", async () => {
    let write = () => {};
    const { kept, store } = memory({
      set: (_id, { status }) =>
        status === "done" ? new Promise<void>((resolve) => (write = resolve)) : undefined,
    });
    const { make, answer } = hosts({ limits: { hookTimeout: 20 } });
    const host = make({ store, maxEnded: 0 });
    await host.start();
    await host.port.start({ id: "quick", input: "quick" });
    const quick = wait(host, "quick");
    await answer("quick", say("hi"));
    expect(await quick).toMatchObject({ status: "done", error: { code: "AI_AGENT" } });
    write();
    await Bun.sleep(5);
    expect([...kept.keys()]).toEqual([]);
  });

  test("a run that takes the id of one that gave way is written after that one has left the store", async () => {
    let remove = () => {};
    const { kept, store } = memory();
    const { make, answer, lose } = hosts();
    const host = make({
      store: {
        ...store,
        async delete(id) {
          await new Promise<void>((resolve) => (remove = resolve));
          kept.delete(id);
        },
      },
      maxEnded: 0,
    });
    await host.start();
    await host.port.start({ id: "chat", input: "chat" });
    await answer("chat", say("bye"));
    await waitFor(async () => (await listOf(host)).length === 0);
    expect((await host.port.start({ id: "chat", input: "chat" })).status).toBe("running");
    await Bun.sleep(5);
    remove();
    await lose("chat");
    // The store has the new run, so a crash doesn't lose it.
    expect(kept.get("chat")?.status).toBe("running");
  });
});

// @doc docs/reference/ai.md#the-agent-connector
describe("what the agent host holds", () => {
  test("a start takes its id at once, and waits for no store", async () => {
    const { store } = memory({
      get: () => new Promise(() => {}),
      set: () => new Promise(() => {}),
    });
    const { make } = hosts();
    const host = make({ store });
    await host.start();
    const first = host.port.start({ id: "one", input: "one" });
    const second = reasonOf(host.port.start({ id: "one", input: "again" }));
    expect(await first).toEqual({ id: "one", status: "running", steps: 0 });
    expect(await second).toBe("exists");
    expect(await listOf(host)).toEqual(["one running"]);
  });

  test("who hears from emit that a run pauses, or ends, can resume or cancel it at once", async () => {
    for (const type of ["pause", "end"] as const) {
      for (const act of ["resume", "cancel"] as const) {
        const { make, answer, ran } = hosts();
        let done: Promise<{ status: string }> | undefined;
        const host: AgentHost = make({
          emit: ({ id, event }) => {
            if (event.type !== type) return;
            done ??=
              act === "cancel"
                ? host.port.cancel({ id })
                : host.port.resume({ id, answers: { pay: "allow" } });
          },
        });
        await host.start();
        await host.port.start({ id: "pays", input: "pays" });
        await answer("pays", calls("pay"));
        const { status } = await waitFor(() => done);
        expect(status).toBe(act === "cancel" ? "cancelled" : "running");
        if (act === "resume") await waitFor(() => ran.length === 1);
      }
    }
  });

  test("maxRuns counts the runs that wait for an approval, which still take their answers", async () => {
    const { make, answer } = hosts();
    const host = make({ maxRuns: 1 });
    await host.start();
    await host.port.start({ id: "pays", input: "pays" });
    await answer("pays", calls("pay"));
    expect((await wait(host, "pays")).status).toBe("paused");
    const full = await errorOf(host.port.start({ id: "next", input: "next" }));
    expect(full.code).toBe("RACK_OVERLOADED");
    expect(full.message).toBe("the agent host has 1 runs that haven't ended, and its maxRuns is 1");
    expect(await host.port.resume({ id: "pays", answers: { pay: "allow" } })).toEqual({
      id: "pays",
      status: "running",
      steps: 1,
    });
    await answer("pays", say("paid"));
    expect((await wait(host, "pays")).status).toBe("done");
    expect((await host.port.start({ id: "next", input: "next" })).status).toBe("running");
    // One that has ended takes a place again as it goes on.
    const more = await errorOf(host.port.resume({ id: "pays", input: "more" }));
    expect(more.code).toBe("RACK_OVERLOADED");
  });

  test("the runs that ended first give way beyond maxEnded, also after a swap", async () => {
    const { make, next, asked, answer } = hosts();
    const one = make({ maxEnded: 2 });
    await one.start();
    for (const id of ["a", "b", "c"]) await one.port.start({ id, input: id });
    await asked("c");
    const end = async (host: AgentHost, id: string) => {
      const ended = wait(host, id);
      await answer(id, say("done"));
      await ended;
    };
    await end(one, "b");
    await end(one, "a");
    const stopping = one.stop();
    await answer("c", calls("look"));
    await stopping;
    const two = await next(one, { maxEnded: 2 });
    await end(two, "c");
    expect(await listOf(two)).toEqual(["a done", "c done"]);
  });

  test("a run that goes on after its end doesn't give way while it runs, and its events' numbers go on", async () => {
    const { make, asked, answer, events } = hosts();
    const host = make({ maxEnded: 1 });
    await host.start();
    const end = async (id: string) => {
      const ended = wait(host, id);
      await answer(id, say("done"));
      await ended;
    };
    await host.port.start({ id: "a", input: "a" });
    await end("a");
    await host.port.resume({ id: "a", input: "and now?" });
    await asked("a");
    for (const id of ["b", "c"]) {
      await host.port.start({ id, input: id });
      await end(id);
    }
    expect(await listOf(host)).toEqual(["a running", "c done"]);
    await end("a");
    expect(events("a")).toEqual([
      "1 start",
      "2 message",
      "3 end done",
      "4 start",
      "5 message",
      "6 end done",
    ]);
  });

  test("a run that a smaller maxStateBytes stops fails, and gives up its place", async () => {
    const { make, asked, answer } = hosts();
    const one = make();
    await one.start();
    await one.port.start({ id: "looks", input: "looks" });
    await asked("looks");
    const stopping = one.stop();
    await answer("looks", calls("look"));
    await stopping;
    const two = make({ maxRuns: 1 }, { limits: { retries: [], maxStateBytes: 10 } });
    two.restore(one.snapshot());
    await two.start();
    const failed = await wait(two, "looks");
    expect([failed.status, failed.state.status]).toEqual(["failed", "failed"]);
    expect(failed.error?.code).toBe("AI_LIMIT");
    expect((await two.port.start({ id: "next", input: "x" })).status).toBe("running");
  });

  test("a wait ends as its caller leaves, while the run goes on for the others", async () => {
    const { make, asked, answer } = hosts();
    const host = make();
    await host.start();
    await host.port.start({ id: "slow", input: "slow" });
    await asked("slow");
    const leaves = new AbortController();
    const stays = new AbortController();
    const left = [wait(host, "slow", leaves.signal)];
    const answered = wait(host, "slow", stays.signal);
    const gone = new Error("the caller left");
    leaves.abort(gone);
    left.push(wait(host, "slow", leaves.signal));
    for (const call of left) expect(await call.catch((error) => error)).toBe(gone);
    await answer("slow", say("hi"));
    expect((await answered).status).toBe("done");
    // One that leaves once it has its answer troubles nobody.
    stays.abort(new Error("late"));
    await Bun.sleep(1);
  });

  test("a snapshot leaves out the largest ended runs beyond maxSnapshotBytes, and no others", async () => {
    const { make, answer } = hosts();
    const host = make({ maxSnapshotBytes: 1_000 });
    await host.start();
    for (const [id, length] of [
      ["small", 1],
      ["large", 2_000],
      ["short", 1],
    ] as const) {
      await host.port.start({ id, input: id });
      await answer(id, say("x".repeat(length)));
      await wait(host, id);
    }
    const { states } = host.snapshot() as { states: AgentState[] };
    expect(states.map(({ id }) => id)).toEqual(["small", "short"]);
  });
});
