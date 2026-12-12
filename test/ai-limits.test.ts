/**
 * Tests of the timeouts, limits, and numbers that racku/ai takes: each in its range, the default
 * for one left out, `undefined`, or `null`, `AI_INVALID` for any other value, where each check is
 * made, the waits of a fraction of a millisecond rounded up, under fake timers, and the limits
 * that an agent keeps as `agent()` checked them.
 *
 * @decision .agents/decisions/261210_222347-long-timeouts.md#timeouts-and-limits-of-rackuai
 * @decision .agents/decisions/261210_222347-long-timeouts.md#tests
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, jest, test } from "bun:test";
import {
  type AgentLimits,
  type AgentResultParts,
  type AgentTool,
  type AiVendor,
  agent,
  agentHost,
  aiError,
  type ChatModel,
  type ChatPort,
  type ChatRequest,
  type ChatResponse,
  type CommandsPort,
  chatClient,
  commandTools,
  type DecisionPort,
  type DecisionRequest,
  decisionClient,
  type GenerationPort,
  type GenerationRequest,
  type GenerationTask,
  generationClient,
  sendChat,
  sendDecision,
  sendGeneration,
  sendGenerationCancel,
  sendGenerationPoll,
  streamChat,
} from "racku/ai";
import { LONGEST_TIMER as AI_BOUND } from "../src/ai/common.ts";
import { RackError } from "../src/errors.ts";
import { LONGEST_TIMER } from "../src/timers.ts";

const LONGEST = 2_147_483_647;

/** A vendor that answers every chat request at once, but one for the model `hang`, never. */
let upstream: ReturnType<typeof Bun.serve>;
beforeAll(() => {
  upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      if (new URL(request.url).pathname === "/ping") return new Response("pong");
      const body = (await request.json()) as { model?: string };
      if (body.model === "hang") return new Promise<Response>(() => {});
      return Response.json({
        id: "msg_1",
        type: "message",
        role: "assistant",
        model: "m",
        content: [{ type: "text", text: "hi" }],
        stop_reason: "end_turn",
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 1 },
      });
    },
  });
});
afterAll(() => upstream.stop(true));

const anthropic = (): AiVendor => ({ api: "anthropic.messages", url: upstream.url.origin });

const chat = (model = "m"): ChatRequest => ({
  model,
  maxOutputTokens: 64,
  messages: [{ role: "user", content: [{ type: "text", text: "Hello" }] }],
});

const say = (text: string): ChatResponse =>
  ({
    model: "m",
    choices: [{ content: [{ type: "text", text }], stopReason: "end" }],
    usage: { inputTokens: 1, outputTokens: 1 },
  }) as ChatResponse;

const calls = (...list: { id: string; name: string }[]): ChatResponse => ({
  model: "m",
  choices: [
    {
      content: list.map((call) => ({ type: "tool_call" as const, ...call, input: "{}" })),
      stopReason: "tool_calls",
    },
  ],
});

/** A model that answers with the next answer of its script, and records the requests. */
function scripted(...answers: (ChatResponse | Error)[]): ChatModel & { requests: ChatRequest[] } {
  const requests: ChatRequest[] = [];
  return {
    requests,
    async complete(request) {
      requests.push(request);
      const answer = answers.shift();
      if (answer === undefined) throw new Error("the script has no more answers");
      if (answer instanceof Error) throw answer;
      return answer;
    },
  };
}

const two: AgentTool = { name: "two", run: () => 2 };

/** What `attempt` throws or rejects with, or `undefined` when it doesn't fail. */
async function failure(attempt: () => unknown): Promise<RackError | undefined> {
  try {
    await attempt();
  } catch (error) {
    if (error instanceof RackError) return error;
    throw error;
  }
  return undefined;
}

/** Timeouts out of their range, and how a message names each: a number by its text. */
const BAD_TIMEOUTS: readonly (readonly [unknown, string])[] = [
  [0, "0"],
  // The range starts at 1, where the request functions took any value above 0.
  [0.5, "0.5"],
  [-1, "-1"],
  [2 ** 31, "2147483648"],
  [Number.NaN, "NaN"],
  [Number.POSITIVE_INFINITY, "Infinity"],
  ["20000", "a string"],
];

/**
 * Holds an option to the range of a timeout: `attempt` takes 1 and 2 147 483 647, and fails with
 * `AI_INVALID` for each value out of the range, with a message that names the option, its range,
 * and the value, and `data` that holds the value under `key`.
 *
 * @param json The error reaches the test as JSON, as from a run's state, which writes `NaN` and
 *   `Infinity` as `null`.
 */
async function holdsTimeout(
  label: string,
  key: string,
  attempt: (value: unknown) => unknown,
  json = false,
): Promise<void> {
  for (const value of [1, LONGEST]) {
    const error = await failure(() => attempt(value));
    expect(error?.code === "AI_INVALID" ? error.message : "taken").toBe("taken");
  }
  for (const [value, named] of BAD_TIMEOUTS) {
    const error = await failure(() => attempt(value));
    expect(error?.code).toBe("AI_INVALID");
    expect(error?.message).toBe(
      `${label} is a number of milliseconds from 1 to 2147483647, not ${named}`,
    );
    const held = (error?.data as Record<string, unknown> | undefined)?.[key];
    expect(held).toEqual(json ? JSON.parse(JSON.stringify(value)) : value);
  }
}

/** Holds an option to the range of a count: a whole number of at least `least`. */
async function holdsCount(
  name: string,
  least: 0 | 1,
  attempt: (value: unknown) => unknown,
): Promise<void> {
  expect(await failure(() => attempt(least))).toBeUndefined();
  const bad: [number, string][] = [
    [least - 1, String(least - 1)],
    [1.5, "1.5"],
    // A whole number is a safe integer.
    [2 ** 53, "9007199254740992"],
    [Number.NaN, "NaN"],
    [Number.POSITIVE_INFINITY, "Infinity"],
  ];
  for (const [value, named] of bad) {
    const error = await failure(() => attempt(value));
    expect(error?.code).toBe("AI_INVALID");
    expect(error?.message).toBe(`${name} is a whole number of at least ${least}, not ${named}`);
    expect((error?.data as Record<string, unknown> | undefined)?.[name]).toEqual(value);
  }
}

/** Lets promise reactions run until `done()`, or for a while; fake timers hold only timers. */
async function until(done: () => boolean = () => false): Promise<void> {
  for (let turn = 0; turn < 1_000 && !done(); turn++) await Promise.resolve();
}

// @doc docs/reference/limits.md#rackuai
// @doc docs/reference/errors.md#codes-of-rackuai
test("racku/ai bounds its timeouts by the rack's LONGEST_TIMER, the longest delay that a timer waits", () => {
  expect(AI_BOUND).toBe(LONGEST_TIMER);
  expect(AI_BOUND).toBe(LONGEST);
});

// @doc docs/reference/ai.md#request-functions
// @doc docs/reference/limits.md#rackuai
// @doc docs/reference/errors.md#codes-of-rackuai
describe("the request functions", () => {
  test("take a timeout from 1 to 2 147 483 647 ms, and refuse any other with AI_INVALID", async () => {
    await holdsTimeout("timeout", "timeout", (timeout) =>
      sendChat(anthropic(), chat(), { timeout: timeout as number }),
    );
    // Every request function checks its options first, with the same check, so the rest of
    // what they get doesn't matter here.
    const options = { timeout: 2 ** 31 };
    for (const attempt of [
      () => streamChat(anthropic(), chat(), options),
      () => sendGeneration({} as never, {} as never, options),
      () => sendGenerationPoll({} as never, {} as never, options),
      () => sendGenerationCancel({} as never, {} as never, options),
      () => sendDecision({} as never, {} as never, options),
    ]) {
      expect((await failure(attempt))?.message).toBe(
        "timeout is a number of milliseconds from 1 to 2147483647, not 2147483648",
      );
    }
  });

  test("take their default timeout for one left out, undefined, or null", async () => {
    for (const options of [{}, { timeout: undefined }, { timeout: null as never }]) {
      expect((await sendChat(anthropic(), chat(), options)).choices).toHaveLength(1);
    }
  });
});

// @doc docs/reference/ai.md#clients
// @doc docs/reference/limits.md#rackuai
describe("clients", () => {
  test("a client, and a client's call, take a timeout from 1 to 2 147 483 647 ms, and refuse any other before the port gets a call", async () => {
    const seen: (number | undefined)[] = [];
    const port: ChatPort = {
      complete: (_input, options) => {
        seen.push(options?.timeout);
        return Promise.resolve(say("hi"));
      },
      stream: () => Promise.reject(new Error("not used")),
    };
    const vendor: AiVendor = { api: "openai.chat" };
    await holdsTimeout("timeout", "timeout", (timeout) =>
      chatClient(port, vendor, { timeout: timeout as number }),
    );
    await holdsTimeout("timeout", "timeout", (timeout) =>
      generationClient({} as GenerationPort, { api: "bfl.flux" }, { timeout: timeout as number }),
    );
    await holdsTimeout("timeout", "timeout", (timeout) =>
      decisionClient(
        {} as DecisionPort,
        { api: "typesafe.systemone" },
        { timeout: timeout as number },
      ),
    );
    const client = chatClient(port, vendor);
    await holdsTimeout("timeout", "timeout", (timeout) =>
      client.complete(chat(), { timeout: timeout as number }),
    );
    expect(seen).toEqual([1, LONGEST]);
    // A client's timeout, and then the default, stand in for one left out, undefined, or null.
    seen.length = 0;
    await chatClient(port, vendor, { timeout: null as never }).complete(chat(), {
      timeout: null as never,
    });
    await chatClient(port, vendor, { timeout: 5_000 }).complete(chat(), { timeout: undefined });
    await chatClient(port, vendor, { timeout: undefined }).complete(chat(), {});
    await chatClient(port, vendor, { timeout: 5_000 }).complete(chat());
    expect(seen).toEqual([600_000, 5_000, 600_000, 5_000]);
  });

  test("a client's call that fails its checks returns a promise that rejects with AI_INVALID, before the port gets the call", async () => {
    let called = 0;
    const port = () => {
      called++;
      return Promise.resolve(undefined as never);
    };
    const chatting = chatClient({ complete: port, stream: port }, { api: "openai.chat" });
    const images = generationClient({ start: port, get: port, cancel: port }, { api: "bfl.flux" });
    const deciding = decisionClient({ decide: port }, { api: "typesafe.systemone" });
    const bad = { timeout: Number.NaN };
    const attempts: (() => Promise<unknown>)[] = [
      () => chatting.complete(chat(), bad),
      () => chatting.stream(chat(), bad),
      () => images.start({} as GenerationRequest, bad),
      () => images.get({} as GenerationTask, bad),
      () => images.cancel({} as GenerationTask, bad),
      () => deciding.decide({} as DecisionRequest, bad),
      // The setting that a call's headers make is checked as it starts too.
      () => chatting.complete(chat(), { headers: { "not a token": "x" } }),
    ];
    for (const attempt of attempts) {
      let returned: Promise<unknown> | undefined;
      expect(() => {
        returned = attempt();
      }).not.toThrow();
      expect(returned).toBeInstanceOf(Promise);
      expect((await failure(() => returned))?.code).toBe("AI_INVALID");
    }
    expect(called).toBe(0);
  });
});

// @doc docs/reference/ai.md#tools-of-an-agent
describe("tools", () => {
  test("a tool's timeout from 1 to 2 147 483 647 ms is taken, and any other fails the run with AI_INVALID, also from a tools function", async () => {
    await holdsTimeout(
      "the timeout of the tool slow",
      "timeout",
      async (timeout) => {
        const result = await agent({
          model: scripted(calls({ id: "c1", name: "slow" }), say("done")),
          tools: () => [{ name: "slow", timeout: timeout as number, run: () => "ok" }],
        }).run("go").done;
        if (result.error !== undefined) {
          throw new RackError(result.error.code, result.error.message, result.error.data);
        }
        expect(result.status).toBe("done");
      },
      true,
    );
  });

  test("a tool's timeout left out, undefined, or null takes the limit toolTimeout", async () => {
    for (const given of [{}, { timeout: undefined }, { timeout: null as never }]) {
      const ended: AgentResultParts[] = [];
      const slow: AgentTool = { name: "slow", ...given, run: () => new Promise<never>(() => {}) };
      const model = scripted(calls({ id: "c1", name: "slow" }), say("done"));
      const result = await agent({ model, tools: [slow], limits: { toolTimeout: 50 } }).run("go", {
        onEvent: (event) => {
          if (event.type === "tool_end") ended.push(event.result);
        },
      }).done;
      expect(result.status).toBe("done");
      expect(ended).toEqual([
        { content: [{ type: "text", text: "the call didn't end within 50 ms" }], error: true },
      ]);
    }
  });

  test("a run's calls wait each tool's timeout as the run checked it, whatever the tool says later", async () => {
    const ended: AgentResultParts[] = [];
    const slow: AgentTool = {
      name: "slow",
      timeout: 200,
      run: async () => {
        await Bun.sleep(50);
        return "ok";
      },
    };
    const model = scripted(calls({ id: "c1", name: "slow" }), say("done"));
    const result = await agent({
      model,
      tools: [slow],
      hooks: {
        // The run checked the timeout before it called its model, and the call waits that value.
        beforeTool: () => {
          slow.timeout = Number.NaN;
          return undefined;
        },
        // The run checks its tools again before its next model call.
        afterTool: () => {
          slow.timeout = 200;
          return undefined;
        },
      },
    }).run("go", {
      onEvent: (event) => {
        if (event.type === "tool_end") ended.push(event.result);
      },
    }).done;
    expect(ended).toEqual([{ content: [{ type: "text", text: "ok" }] }]);
    expect(result.status).toBe("done");
  });

  test("commandTools() takes a timeout from 1 to 2 147 483 647 ms, and refuses any other before it calls list()", async () => {
    const listed: (number | undefined)[] = [];
    const port: CommandsPort = {
      list: (_input, options) => {
        listed.push(options?.timeout);
        return Promise.resolve([{ name: "clock.now" }]);
      },
      run: () => Promise.resolve("noon"),
    };
    await holdsTimeout("timeout", "timeout", (timeout) =>
      commandTools(port, { timeout: timeout as number }),
    );
    expect(listed).toEqual([1, LONGEST]);
    // Its tools wait the timeout that it checked, and one left out, undefined, or null takes 120 000 ms.
    expect((await commandTools(port, { timeout: 5_000 }))[0]?.timeout).toBe(5_000);
    for (const options of [undefined, {}, { timeout: undefined }, { timeout: null as never }]) {
      expect((await commandTools(port, options))[0]?.timeout).toBe(120_000);
    }
  });
});

// @doc docs/reference/ai.md#limits-of-a-run
// @doc docs/reference/limits.md#rackuai
describe("the limits of a run", () => {
  test("modelTimeout, toolTimeout, and hookTimeout take 1 to 2 147 483 647 ms, and agent() refuses any other with AI_INVALID", async () => {
    for (const name of ["modelTimeout", "toolTimeout", "hookTimeout"]) {
      await holdsTimeout(name, name, (value) =>
        agent({ model: scripted(), limits: { [name]: value } as AgentLimits }),
      );
    }
  });

  test("retries takes delays from 0 to 2 147 483 647 ms, and agent() refuses anything else with AI_INVALID", async () => {
    for (const retries of [[0], [LONGEST], []]) {
      expect(
        await failure(() => agent({ model: scripted(), limits: { retries } })),
      ).toBeUndefined();
    }
    const bad: [unknown, string][] = [
      [[-1], "one that holds -1"],
      [[2 ** 31], "one that holds 2147483648"],
      [[1000, Number.NaN], "one that holds NaN"],
      [1000, "1000"],
      ["1000", "a string"],
    ];
    for (const [retries, named] of bad) {
      const error = await failure(() =>
        agent({ model: scripted(), limits: { retries } as AgentLimits }),
      );
      expect(error?.code).toBe("AI_INVALID");
      expect(error?.message).toBe(
        `retries is an array of numbers of milliseconds from 0 to 2147483647, not ${named}`,
      );
      expect(error?.data).toEqual({ retries });
    }
  });

  test("the counts take whole numbers from their least, and agent() refuses any other with AI_INVALID", async () => {
    for (const name of [
      "maxSteps",
      "maxToolCalls",
      "maxParallelTools",
      "maxToolOutput",
      "maxStateBytes",
    ]) {
      await holdsCount(name, 1, (value) =>
        agent({ model: scripted(), limits: { [name]: value } as AgentLimits }),
      );
    }
    await holdsCount("maxContinues", 0, (value) =>
      agent({ model: scripted(), limits: { maxContinues: value } as AgentLimits }),
    );
  });

  test("a limit left out, undefined, or null takes its default", async () => {
    for (const limits of [{ maxSteps: undefined }, { maxSteps: null }]) {
      const model = scripted(
        ...Array.from({ length: 70 }, (_, i) => calls({ id: `c${i}`, name: "two" })),
      );
      const result = await agent({ model, tools: [two], limits: limits as AgentLimits }).run("go")
        .done;
      expect(result.error).toMatchObject({
        code: "AI_LIMIT",
        data: { limit: "maxSteps", value: 64 },
      });
      expect(model.requests).toHaveLength(64);
    }
    const slow: ChatModel = {
      complete: async () => {
        await Bun.sleep(100);
        return say("late");
      },
    };
    for (const modelTimeout of [undefined, null]) {
      const limits = { modelTimeout, retries: [] } as AgentLimits;
      const result = await agent({ model: slow, limits }).run("go").done;
      expect([result.status, result.text]).toEqual(["done", "late"]);
    }
  });

  test("agent() keeps the limits as it checked them: a change to the definition's after it reaches no run, and agent.definition stays the caller's", async () => {
    const model = scripted(say("one"), say("two"));
    const limits: AgentLimits = { maxSteps: 3 };
    const definition = { model, limits };
    const made = agent(definition);
    limits.maxSteps = 0;
    const started = await made.run("go").done;
    expect(started.status).toBe("done");
    const resumed = await made.resume(started.state, { input: "again" }).done;
    expect(resumed.status).toBe("done");
    expect(model.requests).toHaveLength(2);
    expect(made.definition).toBe(definition);
    expect(made.definition.limits).toEqual({ maxSteps: 0 });
  });

  test("retries left out, undefined, or null waits its default delays of 1 000, 4 000, and 15 000 ms", async () => {
    for (const limits of [{}, { retries: undefined }, { retries: null }]) {
      jest.useFakeTimers();
      try {
        const calledAt: number[] = [];
        const model: ChatModel = {
          async complete() {
            calledAt.push(performance.now());
            if (calledAt.length <= 3) throw aiError({ message: "busy", type: "overloaded" });
            return say("ok");
          },
        };
        let retried = 0;
        const run = agent({ model, limits: limits as AgentLimits }).run("go", {
          // Emitted just before each wait is armed.
          onEvent: (event) => {
            if (event.type === "retry") retried++;
          },
        });
        for (const [attempt, delay] of [1_000, 4_000, 15_000].entries()) {
          await until(() => retried === attempt + 1);
          jest.advanceTimersByTime(delay - 1);
          await until();
          expect(calledAt).toHaveLength(attempt + 1);
          jest.advanceTimersByTime(1);
          await until(() => calledAt.length === attempt + 2);
        }
        expect(calledAt).toEqual([0, 1_000, 5_000, 20_000]);
        expect((await run.done).status).toBe("done");
      } finally {
        jest.useRealTimers();
      }
    }
  });

  test("agent() keeps its own copy of retries: a change to the definition's array after it reaches no run", async () => {
    jest.useFakeTimers();
    try {
      const calledAt: number[] = [];
      const model: ChatModel = {
        async complete() {
          calledAt.push(performance.now());
          if (calledAt.length === 1) throw aiError({ message: "busy", type: "overloaded" });
          return say("ok");
        },
      };
      const retries = [50];
      const made = agent({ model, limits: { retries } });
      retries[0] = Number.NaN;
      let retried = false;
      const run = made.run("go", {
        onEvent: (event) => {
          if (event.type === "retry") retried = true;
        },
      });
      await until(() => retried);
      jest.advanceTimersByTime(49);
      await until();
      expect(calledAt).toEqual([0]);
      jest.advanceTimersByTime(1);
      await until(() => calledAt.length === 2);
      expect(calledAt).toEqual([0, 50]);
      expect((await run.done).status).toBe("done");
    } finally {
      jest.useRealTimers();
    }
  });
});

// @doc docs/reference/ai.md#the-agent-connector
// @doc docs/reference/limits.md#rackuai
describe("the agent host", () => {
  test("agentHost() takes a stopTimeout from 1 to 2 147 483 647 ms and its counts from their least, and refuses any other with AI_INVALID when it is called", async () => {
    const made = agent({ model: scripted() });
    await holdsTimeout("stopTimeout", "stopTimeout", (value) =>
      agentHost(made, { stopTimeout: value as number }),
    );
    await holdsCount("maxRuns", 1, (value) => agentHost(made, { maxRuns: value as number }));
    await holdsCount("maxSnapshotBytes", 1, (value) =>
      agentHost(made, { maxSnapshotBytes: value as number }),
    );
    await holdsCount("maxEnded", 0, (value) => agentHost(made, { maxEnded: value as number }));
    const nulls = { maxRuns: null, maxEnded: null, stopTimeout: null, maxSnapshotBytes: null };
    expect(await failure(() => agentHost(made, nulls as never))).toBeUndefined();
  });

  /** The host's numbers left out, given as `undefined`, and given as `null`. */
  const unset: readonly object[] = [
    {},
    {
      maxRuns: undefined,
      maxEnded: undefined,
      stopTimeout: undefined,
      maxSnapshotBytes: undefined,
    },
    { maxRuns: null, maxEnded: null, stopTimeout: null, maxSnapshotBytes: null },
  ];

  test("agentHost() takes maxRuns 64 and stopTimeout 10 000 ms for each left out, undefined, or null", async () => {
    for (const options of unset) {
      jest.useFakeTimers();
      try {
        let called = 0;
        let aborted = 0;
        const model: ChatModel = {
          complete(_request, { signal }) {
            called++;
            signal.addEventListener("abort", () => aborted++);
            return new Promise<never>(() => {});
          },
        };
        const host = agentHost(agent({ model }), options as never);
        await host.start();
        for (let run = 0; run < 64; run++) await host.port.start({ input: "go" });
        const over = await failure(() => host.port.start({ input: "go" }));
        expect([over?.code, over?.data]).toEqual(["RACK_OVERLOADED", { maxRuns: 64 }]);
        await until(() => called === 64);
        let stopped = false;
        const stopping = host.stop().then(() => {
          stopped = true;
        });
        jest.advanceTimersByTime(9_999);
        await until();
        expect(aborted).toBe(0);
        jest.advanceTimersByTime(1);
        await until(() => aborted === 64);
        expect(aborted).toBe(64);
        // stop() lets the runs' ends update their entries, with a timer of 0.
        for (let tick = 0; tick < 10 && !stopped; tick++) {
          jest.advanceTimersByTime(1);
          await until(() => stopped);
        }
        await stopping;
      } finally {
        jest.useRealTimers();
      }
    }
  });

  test("agentHost() takes maxEnded 64 and maxSnapshotBytes 256 MiB for each left out, undefined, or null", async () => {
    for (const options of unset) {
      const host = agentHost(
        agent({ model: { complete: async () => say("hi") } }),
        options as never,
      );
      await host.start();
      const ids: string[] = [];
      for (let run = 0; run < 65; run++) {
        const { id } = await host.port.start({ input: "go" });
        ids.push(id);
        await host.port.wait({ id }, { signal: new AbortController().signal });
      }
      await until();
      // Of 65 ended runs, the host keeps the states of the 64 newest.
      const gone = await failure(() => host.port.get({ id: ids[0] as string }));
      expect([gone?.code, (gone?.data as { reason?: string } | undefined)?.reason]).toEqual([
        "AI_AGENT",
        "unknown_run",
      ]);
      expect((await host.port.get({ id: ids[1] as string })).status).toBe("done");
      // Their states are far below 256 MiB, so a snapshot keeps every one.
      expect((host.snapshot() as { states: unknown[] }).states).toHaveLength(64);
      await host.stop();
    }
  });
});

// A timer drops a delay's fraction, so each site of racku/ai rounds its value up.
// @doc docs/reference/ai.md#request-functions
// @doc docs/reference/ai.md#limits-of-a-run
// @doc docs/reference/ai.md#tools-of-an-agent
// @doc docs/reference/ai.md#the-agent-connector
describe("a timeout or a wait of 1.5 ms, under fake timers, ends at 2 ms and not at 1", () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  /** A model whose calls never answer, and that records when one is aborted. */
  function stuck(): ChatModel & { called: boolean; abortedAt: number | undefined } {
    const model = {
      called: false,
      abortedAt: undefined as number | undefined,
      complete(_request: ChatRequest, { signal }: { signal: AbortSignal }) {
        model.called = true;
        signal.addEventListener("abort", () => {
          model.abortedAt = performance.now();
        });
        return new Promise<never>(() => {});
      },
    };
    return model;
  }

  test("a model call", async () => {
    const model = stuck();
    const run = agent({ model, limits: { modelTimeout: 1.5, retries: [] } }).run("go");
    await until(() => model.called);
    jest.advanceTimersByTime(1);
    await until();
    expect(model.abortedAt).toBeUndefined();
    jest.advanceTimersByTime(1);
    await until();
    expect(model.abortedAt).toBe(2);
    expect((await run.done).error).toMatchObject({
      code: "AI_AGENT",
      data: { where: "model", reason: "timeout" },
    });
  });

  test("a hook", async () => {
    let hooked = false;
    const run = agent({
      model: scripted(say("x")),
      hooks: {
        // Runs once its timer is armed.
        beforeModel: () => {
          hooked = true;
          return new Promise<never>(() => {});
        },
      },
      limits: { hookTimeout: 1.5 },
    }).run("go");
    let ended = false;
    void run.done.then(() => {
      ended = true;
    });
    await until(() => hooked);
    jest.advanceTimersByTime(1);
    await until();
    expect(ended).toBe(false);
    jest.advanceTimersByTime(1);
    await until(() => ended);
    expect((await run.done).error).toMatchObject({
      code: "AI_AGENT",
      data: { hook: "beforeModel", reason: "timeout" },
    });
  });

  test("a tool", async () => {
    let started = false;
    let abortedAt: number | undefined;
    const slow: AgentTool = {
      name: "slow",
      timeout: 1.5,
      run(_input, context) {
        started = true;
        context.signal.addEventListener("abort", () => {
          abortedAt = performance.now();
        });
        return new Promise<never>(() => {});
      },
    };
    const model = scripted(calls({ id: "c1", name: "slow" }), say("done"));
    const run = agent({ model, tools: [slow] }).run("go");
    await until(() => started);
    jest.advanceTimersByTime(1);
    await until();
    expect(abortedAt).toBeUndefined();
    jest.advanceTimersByTime(1);
    await until();
    expect(abortedAt).toBe(2);
    expect((await run.done).status).toBe("done");
  });

  test("a wait of retries", async () => {
    const calledAt: number[] = [];
    const model: ChatModel = {
      async complete() {
        calledAt.push(performance.now());
        if (calledAt.length === 1) throw aiError({ message: "busy", type: "overloaded" });
        return say("ok");
      },
    };
    let retried = false;
    const run = agent({ model, limits: { retries: [1.5] } }).run("go", {
      // Emitted just before the wait is armed.
      onEvent: (event) => {
        if (event.type === "retry") retried = true;
      },
    });
    await until(() => retried);
    jest.advanceTimersByTime(1);
    await until();
    expect(calledAt).toEqual([0]);
    jest.advanceTimersByTime(1);
    await until(() => calledAt.length === 2);
    expect(calledAt).toEqual([0, 2]);
    expect((await run.done).status).toBe("done");
  });

  test("a host's stop()", async () => {
    const model = stuck();
    const host = agentHost(agent({ model }), { stopTimeout: 1.5 });
    await host.start();
    await host.port.start({ input: "go" });
    await until(() => model.called);
    let stopped = false;
    const stopping = host.stop().then(() => {
      stopped = true;
    });
    jest.advanceTimersByTime(1);
    await until();
    expect(model.abortedAt).toBeUndefined();
    jest.advanceTimersByTime(1);
    await until();
    expect(model.abortedAt).toBe(2);
    // stop() lets the runs' ends update their entries, with a timer of 0.
    for (let tick = 0; tick < 10 && !stopped; tick++) {
      jest.advanceTimersByTime(1);
      await until(() => stopped);
    }
    await stopping;
  });

  test("a request", async () => {
    // A round trip to the vendor lets the event loop take the request's abort.
    const roundTrip = async () => {
      await (await fetch(`${upstream.url.origin}/ping`)).text();
    };
    let outcome: string | undefined;
    void sendChat(anthropic(), chat("hang"), { timeout: 1.5 }).then(
      () => {
        outcome = "answered";
      },
      (error: RackError) => {
        outcome = `${error.code} ${(error.data as { error: { type: string } }).error.type}`;
      },
    );
    jest.advanceTimersByTime(1);
    for (let trip = 0; trip < 3; trip++) await roundTrip();
    expect(outcome).toBeUndefined();
    jest.advanceTimersByTime(1);
    for (let trip = 0; trip < 20 && outcome === undefined; trip++) await roundTrip();
    expect(outcome).toBe("AI_VENDOR timeout");
  });
});
