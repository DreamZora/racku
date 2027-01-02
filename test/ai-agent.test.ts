/**
 * Tests of the agent loop of racku/ai with a model that the test scripts: each path of the loop
 * and stop reason, hooks and their answers, approvals, pauses, cancels, resuming from each status
 * and from a checkpoint taken during a call, limits, retries, streams, and events.
 *
 * @decision .agents/decisions/261128_071210-ai-agent-loop.md#tests
 * @decision .agents/decisions/261225_232340-agent-host-while-it-stops.md#the-loop
 */
import { describe, expect, test } from "bun:test";
import { toStandardJsonSchema } from "@valibot/to-json-schema";
import {
  type AgentEvent,
  type AgentState,
  type AgentTool,
  type AgentToolContext,
  agent,
  aiError,
  type ChatModel,
  type ChatRequest,
  type ChatResponse,
  type ChatStreamEvent,
  type CommandsPort,
  commandTools,
  pack,
  unpack,
} from "racku/ai";
import * as v from "valibot";
import { RackError } from "../src/errors.ts";

type Answer =
  | ChatResponse
  | Error
  | ((request: ChatRequest) => ChatResponse | Promise<ChatResponse>);

/** A model that answers with the next answer of its script, and records the requests. */
function scripted(...answers: Answer[]): ChatModel & { requests: ChatRequest[] } {
  const requests: ChatRequest[] = [];
  return {
    requests,
    async complete(request) {
      requests.push(structuredClone(request));
      const answer = answers.shift();
      if (answer === undefined) throw new Error("the script has no more answers");
      if (answer instanceof Error) throw answer;
      return typeof answer === "function" ? answer(request) : answer;
    },
  };
}

const say = (text: string, stopReason: string = "end"): ChatResponse =>
  ({
    model: "m",
    choices: [{ content: [{ type: "text", text }], stopReason }],
    usage: { inputTokens: 10, outputTokens: 5 },
  }) as ChatResponse;

const calls = (...list: { id: string; name: string; input: unknown }[]): ChatResponse => ({
  model: "m",
  choices: [
    {
      content: list.map((call) => ({
        type: "tool_call" as const,
        id: call.id,
        name: call.name,
        input: typeof call.input === "string" ? call.input : JSON.stringify(call.input),
      })),
      stopReason: "tool_calls",
    },
  ],
  usage: { inputTokens: 10, outputTokens: 5 },
});

const add: AgentTool = {
  name: "add",
  description: "Adds two numbers",
  input: v.object({ a: v.number(), b: v.number() }),
  run: (input) => {
    const { a, b } = input as { a: number; b: number };
    return a + b;
  },
};

function resultsOf(state: AgentState): unknown[] {
  return state.messages.flatMap((message) =>
    message.content.filter((part) => part.type === "tool_result"),
  );
}

// @doc docs/reference/ai.md#agents
// @doc docs/reference/ai.md#the-agent-loop
// @doc docs/reference/ai.md#tools-of-an-agent
// @doc docs/guides/ai.md#an-agent
describe("the loop", () => {
  test("a run sends the system prompt and the tools, runs a call, and ends with the text", async () => {
    const model = scripted(calls({ id: "c1", name: "add", input: { a: 2, b: 3 } }), say("It's 5."));
    const result = await agent({
      model,
      system: "You add numbers.",
      tools: [add],
      request: { model: "claude-opus-5-5", maxOutputTokens: 1024 },
    }).run("What is 2 + 3?").done;
    expect(result.status).toBe("done");
    expect(result.text).toBe("It's 5.");
    expect(result.stopReason).toBe("end");
    expect(result.usage).toEqual({ inputTokens: 20, outputTokens: 10 });
    const first = model.requests[0] as ChatRequest;
    expect(first.model).toBe("claude-opus-5-5");
    expect(first.system).toEqual([{ type: "text", text: "You add numbers." }]);
    expect(first.tools?.[0]).toMatchObject({
      type: "function",
      name: "add",
      description: "Adds two numbers",
    });
    const parameters = (first.tools?.[0] as { parameters?: { type?: string } } | undefined)
      ?.parameters;
    expect(parameters?.type).toBe("object");
    expect(model.requests[1]?.messages.at(-1)).toEqual({
      role: "user",
      content: [{ type: "tool_result", id: "c1", content: [{ type: "text", text: "5" }] }],
    });
    expect(result.state.messages.map((message) => message.role)).toEqual([
      "user",
      "assistant",
      "user",
      "assistant",
    ]);
  });

  test("the model learns what a tool takes from its input's JSON Schema, else from its parameters, else not", async () => {
    const input = v.object({ title: v.string() });
    const parameters = { type: "object", properties: { at: { type: "string" } } };
    const run = () => "booked";
    const model = scripted(say("Done."));
    await agent({
      model,
      tools: [
        { name: "converted", input: toStandardJsonSchema(input), run },
        { name: "both", input: toStandardJsonSchema(input), parameters, run },
        { name: "given", input, parameters, run },
        { name: "neither", input, run },
      ],
    }).run("Book it.").done;
    const seen = new Map(
      model.requests[0]?.tools?.map((tool) =>
        tool.type === "function" ? [tool.name, tool.parameters] : ["", undefined],
      ),
    );
    expect(seen.get("converted")).toMatchObject({
      type: "object",
      properties: { title: { type: "string" } },
      required: ["title"],
    });
    expect(seen.get("both")).toEqual(seen.get("converted"));
    expect(seen.get("given")).toEqual(parameters);
    expect(seen.get("neither")).toEqual({ type: "object" });
  });

  test("commandTools() makes a tool of each command that it may, and tells of those whose name doesn't fit", async () => {
    const parameters = { type: "object", properties: { order: { type: "number" } } };
    const ran: unknown[] = [];
    const port: CommandsPort = {
      list: () =>
        Promise.resolve([
          { name: "orders.refund", description: "Refunds an order", input: parameters },
          { name: "orders.list", title: "The orders" },
          { name: "orders_list" },
          { name: "x".repeat(60) },
          { name: "hidden" },
        ]),
      run: (input) => {
        ran.push(input);
        return Promise.resolve("done");
      },
    };
    const skipped: string[] = [];
    const tools = await commandTools(port, {
      prefix: "shop",
      filter: (info) => info.name !== "hidden",
      approval: true,
      rerun: true,
      skipped: (info) => skipped.push(info.name),
    });
    expect(tools.map(({ run: _, timeout: __, ...tool }) => tool)).toEqual([
      {
        name: "shop_orders_refund",
        description: "Refunds an order",
        parameters,
        approval: true,
        rerun: true,
      },
      {
        name: "shop_orders_list",
        description: "The orders",
        parameters: { type: "object" },
        approval: true,
        rerun: true,
      },
    ]);
    expect(skipped).toEqual(["orders_list", "x".repeat(60)]);
    const context = { signal: new AbortController().signal } as AgentToolContext;
    expect(await tools[0]?.run({ order: 3 }, context)).toBe("done");
    expect(ran).toEqual([{ name: "orders.refund", input: { order: 3 } }]);
  });

  test("calls run at most maxParallelTools at a time, and their results keep the order of the calls", async () => {
    let running = 0;
    let most = 0;
    const slow: AgentTool = {
      name: "slow",
      run: async (input) => {
        running++;
        most = Math.max(most, running);
        await Bun.sleep((input as { ms: number }).ms);
        running--;
        return (input as { ms: number }).ms;
      },
    };
    const model = scripted(
      calls(
        { id: "a", name: "slow", input: { ms: 30 } },
        { id: "b", name: "slow", input: { ms: 5 } },
        { id: "c", name: "slow", input: { ms: 10 } },
      ),
      say("done"),
    );
    const result = await agent({ model, tools: [slow], limits: { maxParallelTools: 2 } }).run("go")
      .done;
    expect(most).toBe(2);
    expect(resultsOf(result.state)).toEqual([
      { type: "tool_result", id: "a", content: [{ type: "text", text: "30" }] },
      { type: "tool_result", id: "b", content: [{ type: "text", text: "5" }] },
      { type: "tool_result", id: "c", content: [{ type: "text", text: "10" }] },
    ]);
  });

  test("a tool that throws, a tool that doesn't exist, and input that doesn't fit answer with errors", async () => {
    const broken: AgentTool = {
      name: "broken",
      run: () => {
        throw new Error("the disk is full");
      },
    };
    const model = scripted(
      calls(
        { id: "1", name: "broken", input: {} },
        { id: "2", name: "missing", input: {} },
        { id: "3", name: "add", input: { a: "x", b: 1 } },
        { id: "4", name: "add", input: "{not json" },
      ),
      say("sorry"),
    );
    const result = await agent({ model, tools: [broken, add] }).run("go").done;
    expect(result.status).toBe("done");
    const [one, two, three, four] = resultsOf(result.state) as {
      content: { text: string }[];
      error?: boolean;
    }[];
    expect(one?.error).toBe(true);
    expect(one?.content[0]?.text).toBe("the disk is full");
    expect(two?.content[0]?.text).toBe("there is no tool named missing");
    expect(three?.content[0]?.text).toContain("doesn't fit the tool's schema");
    expect(four?.content[0]?.text).toContain("{not json");
    // The call whose input isn't JSON is kept with the input {}, which every chat API takes.
    const assistant = result.state.messages[1]?.content[3] as { input: string };
    expect(assistant.input).toBe("{}");
  });

  test("calls of an answer cut at max_tokens answer with errors and don't run", async () => {
    let ran = false;
    const tool: AgentTool = { name: "t", run: () => (ran = true) };
    const cut = calls({ id: "1", name: "t", input: {} });
    (cut.choices[0] as { stopReason: string }).stopReason = "max_tokens";
    const result = await agent({ model: scripted(cut, say("ok")), tools: [tool] }).run("go").done;
    expect(ran).toBe(false);
    const [only] = resultsOf(result.state) as { content: { text: string }[]; error: boolean }[];
    expect(only?.error).toBe(true);
    expect(only?.content[0]?.text).toContain("maxOutputTokens");
  });

  test("the stop reason pause calls the model again, and other reasons end the run", async () => {
    const model = scripted(say("thinking", "pause"), say("filtered", "content_filter"));
    const result = await agent({ model }).run("go").done;
    expect(model.requests.length).toBe(2);
    expect((model.requests[1]?.messages.at(-1) as { role?: string } | undefined)?.role).toBe(
      "assistant",
    );
    expect(result.status).toBe("done");
    expect(result.stopReason).toBe("content_filter");
  });

  test("beforeStop goes on with a user message, at most maxContinues times", async () => {
    const goOn = agent({
      model: scripted(say("draft"), say("final")),
      hooks: {
        beforeStop: (response) =>
          (response.choices[0]?.content[0] as { text?: string } | undefined)?.text === "draft"
            ? { continue: "Check it." }
            : undefined,
      },
    });
    const result = await goOn.run("write").done;
    expect(result.text).toBe("final");
    expect(result.state.continues).toBe(1);
    const forever = agent({
      model: scripted(say("a"), say("b"), say("c")),
      hooks: { beforeStop: () => ({ continue: "again" }) },
      limits: { maxContinues: 2 },
    });
    const failed = await forever.run("go").done;
    expect(failed.status).toBe("failed");
    expect(failed.error).toMatchObject({ code: "AI_LIMIT", data: { limit: "maxContinues" } });
  });
});

// @doc docs/reference/ai.md#hooks
describe("hooks", () => {
  test("beforeModel and afterModel replace the request and the answer", async () => {
    const model = scripted(say("raw"));
    const result = await agent({
      model,
      hooks: {
        beforeModel: (request) => ({ ...request, temperature: 0 }),
        afterModel: (response) => ({
          ...response,
          choices: [{ content: [{ type: "text", text: "edited" }], stopReason: "end" }],
        }),
      },
    }).run("go").done;
    expect(model.requests[0]?.temperature).toBe(0);
    expect(result.text).toBe("edited");
  });

  test("beforeTool allows, denies, changes the input, answers, or asks; afterTool changes the result", async () => {
    let seen: unknown;
    const echo: AgentTool = {
      name: "echo",
      approval: true,
      run: (input) => {
        seen = input;
        return input;
      },
    };
    const model = scripted(
      calls(
        { id: "allow", name: "echo", input: { n: 1 } },
        { id: "deny", name: "echo", input: { n: 2 } },
        { id: "input", name: "echo", input: { n: 3 } },
        { id: "result", name: "echo", input: { n: 4 } },
      ),
      say("ok"),
    );
    const answers: Record<string, unknown> = {
      allow: "allow",
      deny: { deny: "not allowed" },
      input: { input: { n: 30 } },
      result: { result: "made up" },
    };
    const result = await agent({
      model,
      tools: [echo],
      hooks: {
        beforeTool: (call) => answers[call.id] as never,
        afterTool: (call, result) =>
          call.id === "allow" ? { content: [{ type: "text", text: "after" }] } : result,
      },
    }).run("go").done;
    expect(result.status).toBe("done");
    expect(seen).toEqual({ n: 30 });
    const texts = (resultsOf(result.state) as { content: { text: string }[] }[]).map(
      (r) => r.content[0]?.text,
    );
    expect(texts).toEqual(["after", "not allowed", '{"n":30}', "made up"]);
  });

  test("a hook that throws or doesn't answer in time fails the run with AI_AGENT, a RackError with its code", async () => {
    const thrown = await agent({
      model: scripted(say("x")),
      hooks: {
        beforeModel: () => {
          throw new Error("boom");
        },
      },
    }).run("go").done;
    expect(thrown.status).toBe("failed");
    expect(thrown.error).toMatchObject({
      code: "AI_AGENT",
      data: { where: "hook", hook: "beforeModel" },
    });
    const own = await agent({
      model: scripted(say("x")),
      hooks: {
        afterModel: () => {
          throw new RackError("MY_POLICY", "no");
        },
      },
    }).run("go").done;
    expect(own.error?.code).toBe("MY_POLICY");
    const slow = await agent({
      model: scripted(say("x")),
      hooks: { beforeStop: () => new Promise(() => {}) },
      limits: { hookTimeout: 20 },
    }).run("go").done;
    expect(slow.error).toMatchObject({
      code: "AI_AGENT",
      data: { hook: "beforeStop", reason: "timeout" },
    });
  });

  test("onEvent's errors are ignored, and onCheckpoint sees every safe point", async () => {
    const states: AgentState[] = [];
    const result = await agent({
      model: scripted(calls({ id: "1", name: "add", input: { a: 1, b: 1 } }), say("2")),
      tools: [add],
      hooks: {
        onEvent: () => {
          throw new Error("ignored");
        },
        onCheckpoint: (state) => {
          states.push(state);
        },
      },
    }).run("go").done;
    expect(result.status).toBe("done");
    expect(states.some((state) => state.pending?.[0]?.status === "running")).toBe(true);
    expect(states.at(-1)?.status).toBe("done");
  });
});

// @doc docs/reference/ai.md#approvals-pauses-and-resuming
// @doc docs/reference/ai.md#the-state-of-a-run
describe("approvals, pauses, cancels, and resuming", () => {
  const guarded: AgentTool = { name: "send", approval: true, run: (input) => ({ sent: input }) };

  test("a call that needs an approval pauses the run, and a resume with an answer goes on", async () => {
    const a = agent({
      model: scripted(calls({ id: "s1", name: "send", input: { to: "x" } }), say("sent")),
      tools: [guarded],
    });
    const paused = await a.run("send it").done;
    expect(paused.status).toBe("paused");
    expect(paused.pending?.map((call) => [call.id, call.status])).toEqual([["s1", "approval"]]);
    expect(() => a.resume(paused.state, { answers: { nope: "allow" } })).toThrow(RackError);
    expect(() => a.resume(paused.state, { input: "hi" })).toThrow(RackError);
    const again = await a.resume(paused.state).done;
    expect(again.status).toBe("paused");
    const done = await a.resume(paused.state, { answers: { s1: "allow" } }).done;
    expect(done.status).toBe("done");
    expect(done.text).toBe("sent");
  });

  test("a paused run's state has the calls of the last answer, in its order, with how each stands", async () => {
    const a = agent({
      model: scripted(
        calls(
          { id: "runs", name: "add", input: { a: 2, b: 3 } },
          { id: "waits", name: "send", input: { to: "x" } },
          { id: "changed", name: "add", input: { a: 2, b: "three" } },
          { id: "denied", name: "add", input: { a: 0, b: 0 } },
        ),
        say("done"),
      ),
      tools: [add, guarded],
      hooks: {
        beforeTool: ({ id }) => {
          if (id === "changed") return { input: { a: 2, b: 4 } };
          return id === "denied" ? { deny: "not this one" } : undefined;
        },
      },
    });
    const paused = await a.run("go").done;
    const text = (value: string) => ({ content: [{ type: "text", text: value }] });
    expect(paused.state.pending).toEqual([
      {
        id: "runs",
        name: "add",
        input: '{"a":2,"b":3}',
        status: "done",
        approved: true,
        result: text("5"),
      },
      {
        id: "waits",
        name: "send",
        input: '{"to":"x"}',
        status: "approval",
        reason: "send waits for an approval",
      },
      {
        id: "changed",
        name: "add",
        input: '{"a":2,"b":"three"}',
        status: "done",
        approved: true,
        runInput: '{"a":2,"b":4}',
        result: text("6"),
      },
      {
        id: "denied",
        name: "add",
        input: '{"a":0,"b":0}',
        status: "done",
        result: { ...text("not this one"), error: true },
      },
    ] as typeof paused.state.pending & object);
    expect(paused.state).toMatchObject({
      status: "paused",
      pause: { reason: "send waits for an approval" },
    });
    expect(paused.pending?.map(({ id }) => id)).toEqual(["waits"]);
    const done = await a.resume(paused.state, { answers: { waits: { input: { to: "y" } } } }).done;
    expect(done.status).toBe("done");
    expect(done.state.pending).toBeUndefined();
    const results = resultsOf(done.state) as { id: string; content: { text: string }[] }[];
    expect(results.map(({ id, content }) => [id, content[0]?.text])).toEqual([
      ["runs", "5"],
      ["waits", '{"sent":{"to":"y"}}'],
      ["changed", "6"],
      ["denied", "not this one"],
    ]);
  });

  test("an answer that denies or answers settles the call without running it", async () => {
    let ran = false;
    const tool: AgentTool = { name: "send", approval: () => true, run: () => (ran = true) };
    const a = agent({
      model: scripted(calls({ id: "s1", name: "send", input: {} }), say("ok")),
      tools: [tool],
    });
    const paused = await a.run("go").done;
    const done = await a.resume(paused.state, { answers: { s1: { deny: "no" } } }).done;
    expect(ran).toBe(false);
    expect((resultsOf(done.state)[0] as { error: boolean }).error).toBe(true);
  });

  test("pause() lets the calls under way finish, and stops before the others", async () => {
    const order: string[] = [];
    let run: ReturnType<ReturnType<typeof agent>["run"]> | undefined;
    const step: AgentTool = {
      name: "step",
      run: async (input) => {
        const id = (input as { id: string }).id;
        order.push(id);
        if (id === "1") run?.pause("enough");
        await Bun.sleep(5);
        return id;
      },
    };
    const a = agent({
      model: scripted(
        calls(
          { id: "1", name: "step", input: { id: "1" } },
          { id: "2", name: "step", input: { id: "2" } },
        ),
        say("done"),
      ),
      tools: [step],
      limits: { maxParallelTools: 1 },
    });
    run = a.run("go");
    const paused = await run.done;
    expect(paused.status).toBe("paused");
    expect(order).toEqual(["1"]);
    expect(paused.state.pending?.map((call) => call.status)).toEqual(["done", "waiting"]);
    const done = await a.resume(paused.state).done;
    expect(done.status).toBe("done");
    expect(order).toEqual(["1", "2"]);
  });

  test("a run paused after an answer that asks for its turn to go on calls the model again on resume, with or without new input", async () => {
    for (const input of [undefined, "and this"]) {
      const model = scripted(say("part one", "pause"), say("part two"));
      const a = agent({ model });
      const run = a.run("go", {
        onEvent: (event) => {
          if (event.type === "message") run.pause("enough");
        },
      });
      const paused = await run.done;
      expect(paused).toMatchObject({ status: "paused", stopReason: "pause" });
      const done = await a.resume(paused.state, input === undefined ? {} : { input }).done;
      expect(done).toMatchObject({ status: "done", text: "part two", stopReason: "end" });
      const asked = [{ role: "user" }, { role: "assistant" }];
      expect(model.requests[1]?.messages).toMatchObject(
        input === undefined ? asked : [...asked, { role: "user" }],
      );
    }
  });

  test("cancel() aborts a model call at once", async () => {
    const model: ChatModel = {
      complete: (_, { signal }) =>
        new Promise((_, reject) =>
          signal.addEventListener("abort", () => reject(new Error("aborted"))),
        ),
    };
    const run = agent({ model }).run("go");
    setTimeout(() => run.cancel(), 10);
    const result = await run.done;
    expect(result.status).toBe("cancelled");
  });

  test("a call that a cancel interrupts answers as interrupted on resume, or runs again with rerun", async () => {
    for (const rerun of [false, true]) {
      let runs = 0;
      let run: ReturnType<ReturnType<typeof agent>["run"]> | undefined;
      const tool: AgentTool = {
        name: "pay",
        rerun,
        run: async (_, context) => {
          runs++;
          if (runs === 1) {
            run?.cancel();
            await new Promise((resolve) => context.signal.addEventListener("abort", resolve));
          }
          return "paid";
        },
      };
      const a = agent({
        model: scripted(calls({ id: "p", name: "pay", input: {} }), say("ok")),
        tools: [tool],
      });
      run = a.run("go");
      const cancelled = await run.done;
      expect(cancelled.status).toBe("cancelled");
      expect(cancelled.state.pending?.[0]?.status).toBe("running");
      const done = await a.resume(cancelled.state).done;
      expect(done.status).toBe("done");
      const result = resultsOf(done.state)[0] as { content: { text: string }[]; error?: boolean };
      if (rerun) {
        expect(runs).toBe(2);
        expect(result.content[0]?.text).toBe("paid");
      } else {
        expect(runs).toBe(1);
        expect(result.error).toBe(true);
        expect(result.content[0]?.text).toContain("interrupted");
      }
    }
  });

  test("a checkpoint taken during a call resumes as interrupted, as after a crash", async () => {
    let during: AgentState | undefined;
    const tool: AgentTool = { name: "write", run: () => "written" };
    const a = agent({
      model: scripted(calls({ id: "w", name: "write", input: {} }), say("ok")),
      tools: [tool],
      hooks: {
        onCheckpoint: (state) => {
          if (state.pending?.[0]?.status === "running") during = structuredClone(state);
        },
      },
    });
    await a.run("go").done;
    expect(during?.status).toBe("running");
    const resumed = await agent({ model: scripted(say("after")), tools: [tool] }).resume(
      during as AgentState,
    ).done;
    const result = resultsOf(resumed.state)[0] as { content: { text: string }[] };
    expect(result.content[0]?.text).toContain("interrupted");
    expect(resumed.text).toBe("after");
  });

  /** Runs an agent up to its last state, which its hook keeps writing until `write()`. */
  async function ending(answer: ChatResponse, options: { tools?: AgentTool[]; pause?: true } = {}) {
    let write = () => {};
    const written: string[] = [];
    const heard: string[] = [];
    const a = agent({
      model: scripted(answer, say("later")),
      tools: options.tools ?? [],
      hooks: {
        onCheckpoint: (state) => {
          if (state.status === "running") return;
          written.push(state.status);
          if (written.length === 1) return new Promise<void>((resolve) => (write = resolve));
        },
      },
    });
    const run = a.run("go", {
      onEvent: (event) => {
        heard.push(event.type);
        if (event.type === "message" && options.pause) run.pause("enough");
      },
    });
    while (written.length === 0) await Bun.sleep(1);
    return { a, run, written, heard, write: () => write() };
  }

  test("a pause is told once the run's last state is written", async () => {
    const { run, heard, write } = await ending(
      calls({ id: "s1", name: "send", input: { to: "x" } }),
      { tools: [guarded] },
    );
    expect(heard).toEqual(["start", "message"]);
    write();
    expect((await run.done).status).toBe("paused");
    expect(heard).toEqual(["start", "message", "pause", "end"]);
  });

  test("a cancel while a run writes its last state still ends a run that pauses, and changes nothing of one that ends", async () => {
    const pausing = await ending(say("one", "pause"), { pause: true });
    pausing.run.cancel();
    pausing.write();
    const cancelled = await pausing.run.done;
    expect([cancelled.status, cancelled.state.status, cancelled.error]).toEqual([
      "cancelled",
      "cancelled",
      undefined,
    ]);
    expect(cancelled.state.pause).toBeUndefined();
    expect(pausing.written).toEqual(["paused", "cancelled"]);
    expect(pausing.heard).toEqual(["start", "message", "end"]);

    const done = await ending(say("one"));
    done.run.cancel();
    done.write();
    const ended = await done.run.done;
    expect([ended.status, ended.state.status, ended.error]).toEqual(["done", "done", undefined]);
    expect(done.written).toEqual(["done"]);
  });

  test("a run that was cancelled while a call waited for an approval goes on with new input, and the call answers that it didn't run", async () => {
    const { a, run, write } = await ending(calls({ id: "s1", name: "send", input: {} }), {
      tools: [guarded],
    });
    run.cancel();
    write();
    const { state } = await run.done;
    expect([state.status, state.pending?.[0]?.status]).toEqual(["cancelled", "approval"]);
    const done = await a.resume(state, { input: "never mind" }).done;
    expect([done.status, done.text]).toEqual(["done", "later"]);
    const result = resultsOf(done.state)[0] as { content: { text: string }[]; error?: boolean };
    expect(result.error).toBe(true);
    expect(result.content[0]?.text).toContain("didn't run");
  });

  test("so does a run that failed while a call waited for an approval", async () => {
    const other: AgentTool = { name: "other", run: () => "ok" };
    const hooks = {
      afterTool: () => {
        throw new Error("no");
      },
    };
    const two = calls(
      { id: "s1", name: "send", input: {} },
      { id: "o1", name: "other", input: {} },
    );
    const a = agent({ model: scripted(two, say("later")), tools: [guarded, other], hooks });
    const { state } = await a.run("go").done;
    const pending = state.pending?.map((call) => call.status);
    expect([state.status, pending]).toEqual(["failed", ["approval", "running"]]);
    const done = await a.resume(state, { input: "never mind" }).done;
    expect([done.status, done.text]).toEqual(["done", "later"]);
  });

  test("a done run goes on only with new input, which starts a new turn", async () => {
    const a = agent({ model: scripted(say("one"), say("two")) });
    const first = await a.run("hi").done;
    expect(() => a.resume(first.state)).toThrow(RackError);
    const second = await a.resume(first.state, { input: "again" }).done;
    expect(second.text).toBe("two");
    expect(second.state.steps).toBe(1);
    expect(second.state.messages.length).toBe(4);
  });
});

// @doc docs/reference/ai.md#limits-of-a-run
// @doc docs/reference/limits.md#rackuai
describe("limits, retries, and failures", () => {
  test("maxSteps and maxToolCalls fail the run with AI_LIMIT", async () => {
    const loop = (n: number) =>
      Array.from({ length: n }, (_, i) =>
        calls({ id: `c${i}`, name: "add", input: { a: 1, b: 1 } }),
      );
    const steps = await agent({
      model: scripted(...loop(5)),
      tools: [add],
      limits: { maxSteps: 3 },
    }).run("go").done;
    expect(steps.error).toMatchObject({ code: "AI_LIMIT", data: { limit: "maxSteps" } });
    const many = calls(
      ...Array.from({ length: 4 }, (_, i) => ({ id: `x${i}`, name: "add", input: { a: i, b: 0 } })),
    );
    const toolCalls = await agent({
      model: scripted(many),
      tools: [add],
      limits: { maxToolCalls: 2 },
    }).run("go").done;
    expect(toolCalls.error).toMatchObject({ code: "AI_LIMIT", data: { limit: "maxToolCalls" } });
  });

  test("errors that may pass are retried after each delay, and others fail at once", async () => {
    const events: AgentEvent[] = [];
    const busy = aiError({ message: "busy", type: "overloaded" });
    const retried = await agent({
      model: scripted(busy, busy, say("ok")),
      limits: { retries: [1, 1] },
      hooks: { onEvent: (event) => events.push(event) },
    }).run("go").done;
    expect(retried.status).toBe("done");
    expect(events.filter((event) => event.type === "retry").length).toBe(2);
    const bad = await agent({
      model: scripted(aiError({ message: "bad", type: "invalid_request" })),
      limits: { retries: [1] },
    }).run("go").done;
    expect(bad.error?.code).toBe("AI_VENDOR");
    const thrown = await agent({ model: scripted(new Error("fetch failed")) }).run("go").done;
    expect(thrown.error).toMatchObject({ code: "AI_AGENT", data: { where: "model" } });
  });

  // @decision .agents/decisions/261226_183908-connected-racks.md#impact
  test("a model is asked again once the connection to its rack broke, though it may have worked on the call", async () => {
    const broke = new RackError("RACK_LINK_DOWN", "the connection to wss://models.example/ broke");
    const model = scripted(broke, say("ok"));
    const { status } = await agent({ model, limits: { retries: [1] } }).run("go").done;
    expect([status, model.requests.length]).toEqual(["done", 2]);
  });

  test("a model that doesn't answer in time is retried, then fails", async () => {
    const model: ChatModel = { complete: () => new Promise(() => {}) };
    const result = await agent({ model, limits: { modelTimeout: 10, retries: [1] } }).run("go")
      .done;
    expect(result.error).toMatchObject({
      code: "AI_AGENT",
      data: { where: "model", reason: "timeout" },
    });
  });

  test("a tool that doesn't end in time, or returns what isn't JSON or too much, answers with an error", async () => {
    const tools: AgentTool[] = [
      { name: "hang", timeout: 10, run: () => new Promise(() => {}) },
      { name: "odd", run: () => 10n },
      { name: "big", run: () => "x".repeat(2000) },
    ];
    const model = scripted(
      calls(
        { id: "1", name: "hang", input: {} },
        { id: "2", name: "odd", input: {} },
        { id: "3", name: "big", input: {} },
      ),
      say("ok"),
    );
    const result = await agent({ model, tools, limits: { maxToolOutput: 1000 } }).run("go").done;
    const texts = (resultsOf(result.state) as { content: { text: string }[] }[]).map(
      (r) => r.content[0]?.text ?? "",
    );
    expect(texts[0]).toContain("didn't end within 10 ms");
    expect(texts[1]).toContain("isn't JSON");
    expect(texts[2]).toContain("more than the 1000");
  });

  test("a tools function is asked before each call; repeated names and its failures fail the run", async () => {
    let asked = 0;
    const result = await agent({
      model: scripted(calls({ id: "1", name: "add", input: { a: 1, b: 2 } }), say("3")),
      tools: () => {
        asked++;
        return [add];
      },
    }).run("go").done;
    expect(result.status).toBe("done");
    expect(asked).toBe(2);
    const twice = await agent({ model: scripted(say("x")), tools: [add, add] }).run("go").done;
    expect(twice.error?.code).toBe("AI_INVALID");
    const broken = await agent({
      model: scripted(say("x")),
      tools: () => {
        throw new Error("no devices");
      },
    }).run("go").done;
    expect(broken.error).toMatchObject({ code: "AI_AGENT", data: { where: "tools" } });
  });

  // The state keeps an error's data by racku's rule, where JSON alone dropped what it can't write.
  // @doc docs/reference/ai.md#the-state-of-a-run
  // @decision .agents/decisions/261210_222701-error-data-in-reports.md#rackuai
  test("a run that fails with a bigint in its error's data keeps its digits and n in its state, which the container holds", async () => {
    const loop: Record<string, unknown> = {};
    loop.self = loop;
    for (const [data, written] of [
      [{ count: 12345678901234567890n }, { count: "12345678901234567890n" }],
      [{ count: Object(1n) }, { count: "1n" }],
      [loop, "[object Object]"],
    ] as const) {
      const failure = new RackError("MODEL_DOWN", "the model failed", data);
      const result = await agent({ model: scripted(failure) }).run("go").done;
      expect(result.status).toBe("failed");
      const expected = { code: "MODEL_DOWN", message: "the model failed", data: written };
      expect(result.error).toEqual(expected);
      expect(result.state.error).toEqual(expected);
      const { value } = unpack(pack("agent.state", result.state), "agent.state");
      expect((value as AgentState).error).toEqual(expected);
    }
  });

  test("a state beyond maxStateBytes fails the run", async () => {
    const result = await agent({
      model: scripted(say("x".repeat(500))),
      limits: { maxStateBytes: 100 },
    }).run("go").done;
    expect(result.error).toMatchObject({ code: "AI_LIMIT", data: { limit: "maxStateBytes" } });
  });
});

// @doc docs/reference/ai.md#events-of-a-run
describe("streams and events", () => {
  const streaming = (events: ChatStreamEvent[][]): ChatModel => ({
    complete: () => Promise.reject(new Error("streams only")),
    async *stream() {
      for (const event of events.shift() ?? []) yield event;
    },
  });
  const textEvents = (text: string): ChatStreamEvent[] => [
    { type: "start", model: "m" },
    { type: "part", index: 0, part: { type: "text", text: "" } },
    ...text
      .split("")
      .map((piece) => ({ type: "delta" as const, index: 0, field: "text" as const, text: piece })),
    { type: "part_end", index: 0 },
    { type: "finish", stopReason: "end" },
    { type: "end" },
  ];

  test("a model that streams passes its events on, and a cut stream is retried", async () => {
    const cut = textEvents("hel").slice(0, 3);
    const run = agent({
      model: streaming([cut, textEvents("hello")]),
      limits: { retries: [1] },
    }).run("go");
    const seen: AgentEvent[] = [];
    for await (const event of run.events()) seen.push(event);
    const result = await run.done;
    expect(result.text).toBe("hello");
    expect(seen.some((event) => event.type === "retry")).toBe(true);
    expect(seen.filter((event) => event.type === "model").length).toBeGreaterThan(5);
    expect(seen.at(-1)).toEqual({ type: "end", status: "done", stopReason: "end" });
  });

  test("the events of a run tell of its retries, its messages, and its calls, each with the count of the model's answers so far", async () => {
    let checked = false;
    const a = agent({
      model: scripted(
        aiError({ message: "busy", type: "overloaded" }),
        calls({ id: "c1", name: "add", input: { a: 2, b: 3 } }),
        say("5"),
        say("I checked: 5"),
      ),
      tools: [add],
      hooks: {
        beforeStop: () => {
          if (checked) return undefined;
          checked = true;
          return { continue: "Check it." };
        },
      },
      limits: { retries: [1] },
    });
    const seen: AgentEvent[] = [];
    await a.run("What is 2 + 3?", { id: "sum", onEvent: (event) => void seen.push(event) }).done;
    const call = { id: "c1", name: "add", input: '{"a":2,"b":3}' };
    const text = (value: string) => ({ type: "text" as const, text: value });
    const took = seen.flatMap((event) => (event.type === "tool_end" ? [event.ms] : []))[0] ?? -1;
    expect(took).toBeGreaterThanOrEqual(0);
    expect(seen).toEqual([
      { type: "start", run: "sum", step: 0 },
      { type: "retry", step: 0, attempt: 1, error: { code: "AI_VENDOR", message: "busy" } },
      {
        type: "message",
        step: 1,
        message: { role: "assistant", content: [{ type: "tool_call", ...call }] },
      },
      { type: "tool_start", step: 1, call },
      { type: "tool_end", step: 1, call, result: { content: [text("5")] }, ms: took },
      {
        type: "message",
        step: 1,
        message: {
          role: "user",
          content: [{ type: "tool_result", id: "c1", content: [text("5")] }],
        },
      },
      { type: "message", step: 2, message: { role: "assistant", content: [text("5")] } },
      { type: "message", step: 2, message: { role: "user", content: [text("Check it.")] } },
      { type: "message", step: 3, message: { role: "assistant", content: [text("I checked: 5")] } },
      { type: "end", status: "done", stopReason: "end" },
    ]);
  });

  test("events() holds at most 4096 events, dropping model events, and counts them", async () => {
    const run = agent({ model: streaming([textEvents("x".repeat(5000))]) }).run("go");
    const iterator = run.events();
    await run.done;
    const seen: AgentEvent[] = [];
    for await (const event of iterator) seen.push(event);
    const dropped = seen.find((event) => event.type === "dropped") as { count: number } | undefined;
    expect(dropped?.count).toBeGreaterThan(0);
    expect(seen.at(-1)?.type).toBe("end");
    expect(() => run.events()).toThrow(RackError);
  });
});
