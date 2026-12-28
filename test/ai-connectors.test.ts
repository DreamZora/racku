/**
 * Tests of the chat connector, ai-chat/v1: the AI device in a rack, with each call's setting for
 * a vendor speaking Anthropic's Messages API, here a fake one, answers whole and streaming calls;
 * a vendor's error reaches the caller before and after the stream answers; and a cancelled call
 * stops the device's request to its vendor.
 *
 * @decision .agents/decisions/261128_012949-ai-api-formats.md#the-chat-connector
 * @decision .agents/decisions/261203_231022-ai-vendors.md#the-ai-device
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { RackError } from "racku";
import {
  type AiVendor,
  aiDevice,
  type ChatRequest,
  type ChatStreamEvent,
  collectChat,
  readChatResponse,
  unpackStream,
} from "racku/ai";
import * as F from "./fixtures/ai/chat.ts";
import { errorOf, useRacks, waitFor } from "./fixtures/app.ts";

const encoder = new TextEncoder();
const bodies: Record<string, unknown>[] = [];
let aborted = 0;
let upstream: ReturnType<typeof Bun.serve>;

const sse = (data: Record<string, unknown>) =>
  encoder.encode(`event: ${String(data.type)}\ndata: ${JSON.stringify(data)}\n\n`);
const messageStart = {
  type: "message_start",
  message: {
    id: "msg_s",
    type: "message",
    role: "assistant",
    content: [],
    model: "m",
    stop_reason: null,
    stop_sequence: null,
    usage: { input_tokens: 1, output_tokens: 1 },
  },
};

/** An answer of Chat Completions, of status 200, that its vendor's error cuts. */
function failingChat(stream: boolean): Response {
  const error = { code: 503, message: "Overloaded" };
  const said = { role: "assistant", content: "Hel" };
  const answer = (choice: Record<string, unknown>, more = {}) =>
    JSON.stringify({ id: "gen-1", model: "m", choices: [{ index: 0, ...choice }], ...more });
  const cut = { finish_reason: "error" };
  if (!stream) return new Response(answer({ message: said, ...cut }, { error }));
  const chunks = [answer({ delta: said }), answer({ delta: {}, ...cut }, { error }), "[DONE]"];
  return new Response(chunks.map((data) => `data: ${data}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" },
  });
}

beforeAll(() => {
  upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const body = (await request.json()) as Record<string, unknown>;
      bodies.push(body);
      request.signal.addEventListener("abort", () => aborted++);
      if (body.model === "busy") return Response.json(F.anthropicError.body, { status: 529 });
      if (body.model === "hang") return new Promise<Response>(() => {});
      if (body.model === "fail-chat") return failingChat(body.stream === true);
      if (body.model === "fail-mid" && !body.stream) return Response.json(F.anthropicError.body);
      if (!body.stream) return Response.json(F.anthropicResponse);
      const events =
        body.model === "fail-mid"
          ? [
              messageStart,
              { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
              { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hel" } },
              F.anthropicError.body,
            ]
          : undefined;
      if (body.model === "slow") {
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(sse(messageStart));
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
      }
      if (events !== undefined)
        return new Response(events.map((event) => new TextDecoder().decode(sse(event))).join(""), {
          headers: { "content-type": "text/event-stream" },
        });
      return new Response(F.anthropicStream, { headers: { "content-type": "text/event-stream" } });
    },
  });
});
afterAll(() => upstream.stop(true));

const startRack = useRacks();

async function provider() {
  return startRack({ slots: { 1: aiDevice() } });
}

/** The caller's setting, which goes with each call. */
const vendor = (): AiVendor => ({ api: "anthropic.messages", url: upstream.url.origin });

async function events(stream: ReadableStream<Uint8Array>): Promise<ChatStreamEvent[]> {
  const result: ChatStreamEvent[] = [];
  for await (const { value } of stream.pipeThrough(unpackStream("chat.event")))
    result.push(value as ChatStreamEvent);
  return result;
}

const request = (model: string, stream?: boolean): ChatRequest => ({
  model,
  maxOutputTokens: 100,
  messages: [{ role: "user", content: [{ type: "text", text: "Weather?" }] }],
  ...(stream === undefined ? {} : { stream }),
});

// @doc docs/guides/ai.md#the-chat-connector
// @doc docs/reference/ai.md#the-chat-connector
describe("the chat connector", () => {
  test("complete answers with the whole response, whatever the request's stream says", async () => {
    const { running } = await provider();
    const response = await running.call(
      "ai.chat",
      "complete",
      { vendor: vendor(), request: request("claude-opus-5-5", true) },
      { timeout: 10_000 },
    );
    expect(response).toEqual(readChatResponse("anthropic.messages", F.anthropicResponse));
    expect(bodies.at(-1)?.stream).toBe(false);
  });

  test("stream answers with a byte stream of chat.event envelopes across the backplane", async () => {
    const { running } = await provider();
    const stream = (await running.call(
      "ai.chat",
      "stream",
      { vendor: vendor(), request: request("claude-opus-5-5", false) },
      { timeout: 10_000 },
    )) as ReadableStream<Uint8Array>;
    const collector = collectChat();
    for (const event of await events(stream)) collector.push(event);
    expect(collector.result().choices[0]?.content.map((part) => part.type)).toEqual([
      "reasoning",
      "text",
      "vendor",
      "tool_call",
    ]);
    expect(bodies.at(-1)?.stream).toBe(true);
  });

  test("a vendor's error before the answer reaches the caller as AI_VENDOR with the error form", async () => {
    const { running } = await provider();
    for (const member of ["complete", "stream"]) {
      const error = await errorOf(
        running.call(
          "ai.chat",
          member,
          { vendor: vendor(), request: request("busy") },
          { timeout: 10_000 },
        ),
      );
      expect(error.code).toBe("AI_VENDOR");
      expect((error.data as { error: unknown }).error).toMatchObject({
        message: "Overloaded",
        type: "overloaded",
        status: 529,
      });
    }
  });

  // @decision .agents/decisions/261227_204509-ai-chat-of-other-vendors.md#errors-inside-answers
  // @doc docs/reference/ai.md#errors-inside-answers
  test("a vendor's error inside an answer fails complete with AI_VENDOR, and comes in a stream after what came, with only an end after it", async () => {
    const { running } = await provider();
    for (const [api, model, types] of [
      ["anthropic.messages", "fail-mid", "start part delta error"],
      ["openai.chat", "fail-chat", "start part delta error end"],
    ] as const) {
      const input = { vendor: { ...vendor(), api }, request: request(model) };
      const error = await errorOf(running.call("ai.chat", "complete", input, { timeout: 10_000 }));
      expect(error.code).toBe("AI_VENDOR");
      expect((error.data as { error: unknown }).error).toMatchObject({ type: "overloaded" });
      const stream = (await running.call("ai.chat", "stream", input, {
        timeout: 10_000,
      })) as ReadableStream<Uint8Array>;
      const received = await events(stream);
      expect(received.map((event) => event.type).join(" ")).toBe(types);
      expect(received[3]).toMatchObject({ type: "error", error: { type: "overloaded" } });
    }
  });

  test("a call whose timeout passes stops the provider's request to its vendor", async () => {
    const { running } = await provider();
    const before = aborted;
    const error = await errorOf(
      running.call(
        "ai.chat",
        "complete",
        { vendor: vendor(), request: request("hang") },
        { timeout: 300 },
      ),
    );
    expect(error.code).toBe("RACK_TIMEOUT");
    await waitFor(() => (aborted > before ? true : undefined), 5_000);
  });

  test("a stream that its caller cancels stops the provider's request to its vendor", async () => {
    const { running } = await provider();
    const before = aborted;
    const stream = (await running.call(
      "ai.chat",
      "stream",
      { vendor: vendor(), request: request("slow") },
      {
        timeout: 10_000,
      },
    )) as ReadableStream<Uint8Array>;
    const reader = stream.pipeThrough(unpackStream("chat.event")).getReader();
    expect((await reader.read()).value?.value).toMatchObject({ type: "start", id: "msg_s" });
    await reader.cancel(new RackError("RACK_CANCELLED", "the caller went away"));
    await waitFor(() => (aborted > before ? true : undefined), 5_000);
  });
});
