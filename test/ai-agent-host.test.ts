/**
 * Tests of the agent host and of ai-agent/v1 in a rack: a run whose model is a chat client of the
 * AI device, with tools from a device's commands, its calls, a run that goes on across a hot swap
 * of its device without running in two instances, and a wait that a swap ends.
 *
 * @decision .agents/decisions/261128_071210-ai-agent-loop.md#the-connector
 * @decision .agents/decisions/261128_071210-ai-agent-loop.md#tests
 * @decision .agents/decisions/261203_231022-ai-vendors.md#clients-the-settings-that-a-caller-holds
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { slot } from "racku";
import { type AgentResult, type AgentState, aiDevice } from "racku/ai";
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

function assistant() {
  return startRack({
    slots: {
      1: aiDevice(),
      2: slot("./devices/ai-clock.ts"),
      3: slot("./devices/ai-agent.ts", {
        config: { url: upstream.url.origin, stopTimeout: 300 },
      }),
    },
  });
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
});
