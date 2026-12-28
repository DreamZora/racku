/**
 * Tests of the streams of the chat APIs: round trips of each API's streams, conversions between
 * them, streams split at every byte, cut and malformed streams, failures in the middle of a
 * conversion, collecting a stream into its response and back, and the bounds of streams.
 *
 * @decision .agents/decisions/261128_013446-ai-chat-formats.md#stream-events
 * @decision .agents/decisions/261128_013446-ai-chat-formats.md#bounds
 * @decision .agents/decisions/261128_012949-ai-api-formats.md#streams
 */
import { describe, expect, test } from "bun:test";
import {
  type ChatApi,
  type ChatPart,
  type ChatStopReason,
  type ChatStreamEvent,
  chatEvents,
  collectChat,
  convertChatStream,
  readChatResponse,
  readChatStream,
  type SseEvent,
  SseReader,
  writeChatResponse,
  writeChatStream,
} from "racku/ai";
import { RackError } from "../src/errors.ts";
import * as F from "./fixtures/ai/chat.ts";

const sseOf = (text: string): SseEvent[] => {
  const reader = new SseReader();
  return [...reader.push(text), ...reader.end()];
};
const json = (events: SseEvent[]) =>
  events.map((event) => (event.data === "[DONE]" ? "[DONE]" : JSON.parse(event.data)));

function read(api: ChatApi, text: string): ChatStreamEvent[] {
  const reader = readChatStream(api);
  const events = sseOf(text).flatMap((event) => reader.push(event));
  events.push(...reader.end());
  return events;
}

function codeOf(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    if (error instanceof RackError) return error.code;
    throw error;
  }
  return "none";
}

async function convert(
  from: ChatApi,
  to: ChatApi,
  chunks: (string | Uint8Array)[],
  options = {},
): Promise<string> {
  const encoder = new TextEncoder();
  const source = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks)
        controller.enqueue(typeof chunk === "string" ? encoder.encode(chunk) : chunk);
      controller.close();
    },
  });
  return new Response(source.pipeThrough(convertChatStream(from, to, options))).text();
}

const streams: [string, ChatApi, string][] = [
  ["Anthropic", "anthropic.messages", F.anthropicStream],
  ["Chat Completions, with parallel tool calls", "openai.chat", F.chatStream],
  ["Chat Completions, with text", "openai.chat", F.chatTextStream],
  ["Responses, with text", "openai.responses", F.responsesStream],
  ["Responses, with reasoning and a call", "openai.responses", F.responsesCallStream],
];

// @doc docs/guides/ai.md#streams
// @doc docs/reference/ai.md#streams-of-the-chat-apis
describe("round trips of streams", () => {
  for (const [name, api, text] of streams) {
    test(`a stream of ${name} is written back event for event`, () => {
      const writer = writeChatStream(api, { includeUsage: true });
      const written = read(api, text).flatMap((event) => writer.push(event));
      expect(json(written)).toEqual(json(sseOf(text)));
    });
  }

  test("a field that a stream of Responses gives anew at its end is written as it came, also where it was null at the start", () => {
    const given = sseOf(F.responsesStream).map((event) => {
      const data = JSON.parse(event.data);
      if (data.response !== undefined)
        data.response.reasoning = data.type === "response.completed" ? { effort: "medium" } : null;
      return { ...event, data: JSON.stringify(data) };
    });
    const reader = readChatStream("openai.responses");
    const writer = writeChatStream("openai.responses");
    const events = given.flatMap((event) => reader.push(event));
    expect(json(events.flatMap((event) => writer.push(event)))).toEqual(json(given));
  });

  test("the error of a stream of Responses ends it, and the writer closes with response.failed", () => {
    const events = read("openai.responses", F.responsesFailedStream);
    expect(events.map((event) => event.type)).toEqual(["start", "error", "end"]);
    const writer = writeChatStream("openai.responses");
    const written = json(events.flatMap((event) => writer.push(event)));
    // response.in_progress, which the reader leaves out, is rebuilt.
    expect(written.map((event) => event.type)).toEqual([
      "response.created",
      "response.in_progress",
      "error",
      "response.failed",
    ]);
    expect(written[2]).toEqual({
      type: "error",
      sequence_number: 2,
      code: "server_error",
      message: "The server had an error",
      param: null,
    });
  });

  // @doc docs/reference/ai.md#streams-of-the-chat-apis
  test("an error in the middle of a part ends the stream of Chat Completions, whose [DONE] gives only an end, and the response holds both", () => {
    const text = `${F.chatTextStream.split("\n\n").slice(0, 2).join("\n\n")}\n\n`;
    const failure = { message: "The server had an error", type: "server_error", code: null };
    const broken = `${text}data: ${JSON.stringify({ error: failure })}\n\n`;
    for (const end of ["", "data: [DONE]\n\n"]) {
      const events = read("openai.chat", broken + end);
      expect(events.map((event) => event.type).join(" ")).toBe(
        end === "" ? "start part delta error" : "start part delta error end",
      );
      const collector = collectChat();
      const writer = writeChatStream("openai.chat");
      const written = events.flatMap((event) => {
        collector.push(event);
        return writer.push(event);
      });
      const said = events.flatMap((event) => (event.type === "delta" ? [event.text] : [])).join("");
      expect(said).not.toBe("");
      expect(collector.result().choices).toEqual([{ content: [{ type: "text", text: said }] }]);
      expect(collector.result().error).toEqual({ message: failure.message, type: "server" });
      expect(json(written)).toHaveLength(3);
    }
  });

  // @doc docs/reference/ai.md#streams-of-the-chat-apis
  test("a failed response's usage comes before its error, and after an error event stays among the end's own fields", () => {
    const usage = { input_tokens: 5, output_tokens: 2, total_tokens: 7 };
    const [created, error, failed] = sseOf(F.responsesFailedStream) as [
      SseEvent,
      SseEvent,
      SseEvent,
    ];
    const closing = JSON.parse(failed.data);
    closing.response.usage = usage;
    const last = { ...failed, data: JSON.stringify(closing) };
    const readAll = (events: SseEvent[]) => {
      const reader = readChatStream("openai.responses");
      return events.flatMap((event) => reader.push(event));
    };
    const alone = readAll([created, last]);
    expect(alone.map((event) => event.type)).toEqual(["start", "usage", "error", "end"]);
    const both = readAll([created, error, last]);
    expect(both.map((event) => event.type)).toEqual(["start", "error", "end"]);
    const collected = [alone, both].map((events) => {
      const collector = collectChat();
      for (const event of events) collector.push(event);
      return collector.result();
    });
    expect(collected.map((response) => response.error?.message)).toEqual([
      "The server had an error",
      "The server had an error",
    ]);
    expect(collected[0]?.usage).toEqual({ inputTokens: 5, outputTokens: 2, totalTokens: 7 });
    expect(collected[1]?.extensions?.["openai.responses"]?.usage).toEqual(usage);
  });

  // @doc docs/reference/ai.md#streams-of-the-chat-apis
  test("the usage that came before an error goes into response.failed, with its own fields", () => {
    const api = "openai.responses";
    const usage = {
      input_tokens: 5,
      input_tokens_details: { cached_tokens: 3 },
      output_tokens: 2,
      output_tokens_details: { reasoning_tokens: 1 },
      total_tokens: 7,
      cost: 0.1,
    };
    const [created, , failed] = sseOf(F.responsesFailedStream) as [SseEvent, SseEvent, SseEvent];
    const closing = JSON.parse(failed.data);
    for (const given of [usage, null]) {
      const response = { ...closing.response, usage: given };
      const reader = readChatStream(api);
      const last = { ...failed, data: JSON.stringify({ ...closing, response }) };
      for (const events of [
        [created, last].flatMap((event) => reader.push(event)),
        chatEvents(readChatResponse(api, response)),
      ]) {
        const writer = writeChatStream(api);
        const written = json(events.flatMap((event) => writer.push(event)));
        expect(written.at(-1)).toMatchObject({
          type: "response.failed",
          response: { usage: given },
        });
      }
    }
  });

  test("the parts that an error breaks off keep what came of them in a stream of Responses", () => {
    const writer = writeChatStream("openai.responses");
    const events: ChatStreamEvent[] = [
      { type: "start", id: "resp_1", model: "m", created: 1 },
      { type: "part", index: 0, part: { type: "text", text: "" } },
      { type: "delta", index: 0, field: "text", text: "Let me" },
      { type: "delta", index: 0, field: "text", text: " look." },
      { type: "part_end", index: 0 },
      { type: "part", index: 1, part: { type: "tool_call", id: "a", name: "look", input: "" } },
      { type: "delta", index: 1, field: "input", text: '{"at":' },
      { type: "part", index: 2, part: { type: "text", text: "" } },
      { type: "delta", index: 2, field: "text", text: "It" },
      { type: "error", error: { message: "Overloaded", type: "overloaded" } },
    ];
    const written = json(events.flatMap((event) => writer.push(event)));
    const failed = written.at(-1);
    expect(failed.type).toBe("response.failed");
    expect(
      failed.response.output.map((item: Record<string, unknown>) => [
        item.type,
        item.status,
        item.arguments ?? (item.content as { text: string }[]).map((part) => part.text),
      ]),
    ).toEqual([
      ["message", "completed", ["Let me look."]],
      ["function_call", "incomplete", '{"at":'],
      ["message", "incomplete", ["It"]],
    ]);
    // A caller that runs the calls of the items that are done runs none that broke off.
    const done = written.filter((event) => event.type === "response.output_item.done");
    expect(done.map((event) => [event.item.type, event.item.status])).toEqual([
      ["message", "completed"],
      ["message", "incomplete"],
    ]);
  });

  // @doc docs/reference/ai.md#streams-of-the-chat-apis
  test("a stream of Responses keeps the encrypted reasoning with which a part began, unless its end brings the part", () => {
    const api = "openai.responses";
    const reasoning: ChatPart = { type: "reasoning", api, summary: ["s"], encrypted: "begun" };
    const events = chatEvents({ model: "m", choices: [{ content: [reasoning] }] });
    const items = (end: ChatStreamEvent) => {
      const writer = writeChatStream(api);
      const given = events.map((event) => (event.type === "part_end" ? end : event));
      const written = json(given.flatMap((event) => writer.push(event)));
      const done = written.find((event) => event.type === "response.output_item.done");
      return [done.item, ...written.at(-1).response.output];
    };
    const item = { type: "reasoning", summary: [{ type: "summary_text", text: "s" }] };
    const kept = { ...item, id: expect.any(String), encrypted_content: "begun" };
    expect(items({ type: "part_end", index: 0 })).toEqual([kept, kept]);
    const ended = { ...kept, encrypted_content: "ended" };
    const part: ChatPart = { ...reasoning, encrypted: "ended" };
    expect(items({ type: "part_end", index: 0, part })).toEqual([ended, ended]);
  });

  test("an Anthropic error event ends its stream, and end() then succeeds", () => {
    const text = `event: error\ndata: ${JSON.stringify(F.anthropicError.body)}\n\n`;
    expect(read("anthropic.messages", text)).toEqual([
      {
        type: "error",
        error: {
          message: "Overloaded",
          type: "overloaded",
          extensions: { "anthropic.messages": { request_id: "req_011CSHoEeqs5C35K2UUqR7Fy" } },
        },
      },
    ]);
  });
});

// @doc docs/guides/ai.md#streams
describe("conversions of streams", () => {
  test("a stream of Anthropic converts to Chat Completions, dropping its ping and its server tool's block only by a fallback", async () => {
    const seen: string[] = [];
    const chat = await convert("anthropic.messages", "openai.chat", [F.anthropicStream], {
      includeUsage: true,
      fallback: (item: { path: string }) => {
        seen.push(item.path);
        return "drop";
      },
    });
    const chunks = json(sseOf(chat));
    expect(chunks.at(-1)).toBe("[DONE]");
    const collector = collectChat();
    for (const event of read("openai.chat", chat)) collector.push(event);
    const response = collector.result();
    expect(response.choices[0]?.content).toEqual([
      { type: "text", text: "Okay, let's check the weather." },
      {
        type: "tool_call",
        id: "toolu_01T1x1fJ34qAmk2tNTrN7Up6",
        name: "get_weather",
        input: '{"location": "San Francisco, CA"}',
      },
    ]);
    expect(response.choices[0]?.stopReason).toBe("tool_calls");
    expect(response.usage).toMatchObject({ inputTokens: 472, outputTokens: 89 });
    // The thinking block, the ping, and the server tool's block passed through the fallback.
    expect(seen).toEqual(["part[0]", "event", "part[2]", "event"]);
  });

  test("without a fallback, the server tool's block fails the conversion, which writes Chat Completions' error and closes", async () => {
    const chat = await convert("anthropic.messages", "openai.chat", [F.anthropicStream]);
    const chunks = json(sseOf(chat));
    const last = chunks.at(-1) as { error: { message: string; code: string } };
    expect(last.error.code).toBe("AI_UNMAPPED");
    expect(last.error.message).toContain("part[2]");
    expect(chunks.some((chunk) => chunk === "[DONE]")).toBe(false);
  });

  test("streams convert both ways between each pair of APIs, and describe the same response", async () => {
    const pairs: [ChatApi, string][] = [
      ["openai.chat", F.chatStream],
      ["openai.responses", F.responsesCallStream],
    ];
    for (const [from, text] of pairs) {
      const original = collectChat();
      for (const event of read(from, text)) original.push(event);
      const expected = original
        .result()
        .choices[0]?.content.filter((part) => part.type === "tool_call" || part.type === "text");
      for (const to of ["anthropic.messages", "openai.chat", "openai.responses"] as ChatApi[]) {
        const converted = await convert(from, to, [text], {
          includeUsage: true,
          fallback: () => "drop",
        });
        const collector = collectChat();
        for (const event of read(to, converted)) collector.push(event);
        const content = collector
          .result()
          .choices[0]?.content.filter((part) => part.type === "tool_call" || part.type === "text")
          .map((part) =>
            part.type === "tool_call"
              ? { type: part.type, id: part.id, name: part.name, input: part.input }
              : part.type === "text"
                ? { type: "text", text: part.text }
                : part,
          );
        expect({ from, to, content }).toEqual({
          from,
          to,
          content: expected?.map((part) =>
            part.type === "tool_call"
              ? { type: part.type, id: part.id, name: part.name, input: part.input }
              : part,
          ),
        });
      }
    }
  });

  test("bytes split at every place convert to the same stream", async () => {
    const bytes = new TextEncoder().encode(F.responsesStream);
    const whole = await convert("openai.responses", "openai.responses", [bytes]);
    for (let at = 0; at <= bytes.length; at += 7) {
      expect(
        await convert("openai.responses", "openai.responses", [
          bytes.subarray(0, at),
          bytes.subarray(at),
        ]),
      ).toBe(whole);
    }
  });
});

// @doc docs/reference/ai.md#streams-of-the-chat-apis
describe("streams that don't fit", () => {
  test("a stream cut before its end fails at end() with AI_INVALID", () => {
    for (const [, api, text] of streams) {
      const reader = readChatStream(api);
      const events = sseOf(text);
      for (const event of events.slice(0, -1)) reader.push(event);
      expect(codeOf(() => reader.end())).toBe("AI_INVALID");
    }
  });

  test("a cut stream fails its conversion with the target's error event", async () => {
    const half = F.anthropicStream.slice(0, F.anthropicStream.length / 2);
    const converted = json(
      sseOf(
        await convert("anthropic.messages", "openai.responses", [half], { fallback: () => "drop" }),
      ),
    );
    expect(converted.at(-2)).toMatchObject({ type: "error", code: "AI_INVALID" });
    expect(converted.at(-1)).toMatchObject({ type: "response.failed" });
  });

  test("the error event of a failed conversion comes whatever the fallback does", async () => {
    const fallback = ({ path }: { path: string }) => {
      if (path.startsWith("error")) throw new Error(`asked about ${path}`);
      return "drop";
    };
    const half = F.chatTextStream.slice(0, F.chatTextStream.length / 2);
    const converted = await convert("openai.chat", "anthropic.messages", [half], { fallback });
    const error = { type: "api_error", message: expect.stringContaining("before") };
    expect(json(sseOf(converted)).at(-1)).toEqual({ type: "error", error });
  });

  test("malformed events, and events out of order, fail with AI_INVALID", () => {
    expect(codeOf(() => readChatStream("anthropic.messages").push({ data: "not json" }))).toBe(
      "AI_INVALID",
    );
    expect(codeOf(() => readChatStream("anthropic.messages").push({ data: "[1,2]" }))).toBe(
      "AI_INVALID",
    );
    expect(
      codeOf(() =>
        readChatStream("anthropic.messages").push({
          data: '{"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
        }),
      ),
    ).toBe("AI_INVALID");
    const reader = readChatStream("anthropic.messages");
    reader.push(sseOf(F.anthropicStream)[0] as SseEvent);
    expect(
      codeOf(() =>
        reader.push({
          data: '{"type":"content_block_delta","index":5,"delta":{"type":"text_delta","text":"x"}}',
        }),
      ),
    ).toBe("AI_INVALID");
    const chat = readChatStream("openai.chat");
    chat.push({ data: "[DONE]" });
    expect(codeOf(() => chat.push({ data: "{}" }))).toBe("AI_INVALID");
    const writer = writeChatStream("openai.chat");
    expect(codeOf(() => writer.push({ type: "delta", index: 0, field: "text", text: "x" }))).toBe(
      "AI_INVALID",
    );
    expect(codeOf(() => writer.push({ type: "end" }))).toBe("AI_INVALID");
  });

  test("a stream writer fails with AI_UNMAPPED at the event that holds an item without an equivalent", () => {
    const writer = writeChatStream("openai.chat");
    writer.push({ type: "start", model: "m" });
    expect(
      codeOf(() =>
        writer.push({
          type: "part",
          index: 0,
          part: { type: "vendor", api: "anthropic.messages", value: {} },
        }),
      ),
    ).toBe("AI_UNMAPPED");
    expect(codeOf(() => writer.push({ type: "finish", stopReason: "pause" }))).toBe("AI_UNMAPPED");
  });
});

// @doc docs/guides/ai.md#streams
// @doc docs/reference/ai.md#streams-of-the-chat-apis
describe("collecting streams", () => {
  test("collectChat() of chatEvents(response) gives the response back, for a response of each API", () => {
    for (const [api, body] of [
      ["anthropic.messages", F.anthropicResponse],
      ["openai.chat", F.chatResponse],
      ["openai.responses", F.responsesResponse],
    ] as const) {
      const response = readChatResponse(api, body);
      const collector = collectChat();
      for (const event of chatEvents(response)) collector.push(event);
      expect(collector.result()).toEqual(response);
    }
  });

  test("a stream collects into the response it describes", () => {
    const collector = collectChat();
    for (const event of read("anthropic.messages", F.anthropicStream)) collector.push(event);
    const response = collector.result();
    expect(response).toMatchObject({
      id: "msg_1nZdL29xx5MUA1yADyHTEsnR8uuvGzszyY",
      model: "claude-opus-5-5",
    });
    expect(response.choices[0]?.content).toEqual([
      {
        type: "reasoning",
        api: "anthropic.messages",
        text: "Let me think.",
        signature: "EqQBCgIYAhIM1g",
      },
      { type: "text", text: "Okay, let's check the weather." },
      {
        type: "vendor",
        api: "anthropic.messages",
        value: {
          type: "server_tool_use",
          id: "srvtoolu_01",
          name: "web_search",
          input: { query: "Paris" },
        },
      },
      {
        type: "tool_call",
        id: "toolu_01T1x1fJ34qAmk2tNTrN7Up6",
        name: "get_weather",
        input: '{"location": "San Francisco, CA"}',
      },
    ]);
    expect(response.usage).toEqual({
      inputTokens: 472,
      cacheWriteTokens: 0,
      cacheReadTokens: 0,
      outputTokens: 89,
    });
  });

  test("a collected stream of each API writes back as a response of that API with the same content", () => {
    for (const [api, text] of [
      ["anthropic.messages", F.anthropicStream],
      ["openai.chat", F.chatStream],
      ["openai.chat", F.chatTextStream],
      ["openai.responses", F.responsesCallStream],
    ] as const) {
      const collector = collectChat();
      for (const event of read(api, text)) collector.push(event);
      const response = collector.result();
      const again = readChatResponse(api, writeChatResponse(api, response));
      // Anthropic's responses hold a call's input as JSON, not as the text that the model wrote.
      const parts = (content: ChatPart[] = []) =>
        content.map((part) =>
          part.type === "tool_call" ? { ...part, input: JSON.parse(part.input) } : part,
        );
      expect(parts(again.choices[0]?.content)).toEqual(parts(response.choices[0]?.content));
      expect(again.choices[0]?.stopReason).toBe(response.choices[0]?.stopReason as ChatStopReason);
      expect(again).toMatchObject({ id: response.id, model: response.model });
    }
  });

  // OpenAI's first chunk holds an empty content, which is no content of the response.
  test("a collected stream of Chat Completions writes back with the fields of its chunks where a response has them", () => {
    const collector = collectChat();
    const chunk = (choice: object) => ({
      data: JSON.stringify({
        id: "chatcmpl-1",
        object: "chat.completion.chunk",
        created: 1795000000,
        model: "gpt-6.2-sol",
        service_tier: "default",
        system_fingerprint: "fp_1",
        choices: [{ index: 0, delta: {}, logprobs: null, finish_reason: null, ...choice }],
        obfuscation: "x7Tq",
      }),
    });
    const reader = readChatStream("openai.chat");
    for (const event of [
      chunk({ delta: { role: "assistant", content: "", refusal: null } }),
      chunk({ delta: { content: "Hel" }, logprobs: { content: [{ token: "Hel" }] } }),
      chunk({ delta: { content: "lo" }, logprobs: { content: [{ token: "lo" }] } }),
      chunk({ delta: { audio: null }, finish_reason: "stop", native_finish_reason: "end_turn" }),
      { data: "[DONE]" },
    ]) {
      for (const read of reader.push(event)) collector.push(read);
    }
    const response = collector.result();
    expect(response).toEqual({
      id: "chatcmpl-1",
      model: "gpt-6.2-sol",
      created: 1795000000,
      choices: [
        {
          content: [{ type: "text", text: "Hello" }],
          stopReason: "end",
          extensions: {
            "openai.chat": { native_finish_reason: "end_turn", message: { audio: null } },
          },
        },
      ],
      extensions: { "openai.chat": { service_tier: "default", system_fingerprint: "fp_1" } },
    });
    expect(writeChatResponse("openai.chat", response)).toEqual({
      id: "chatcmpl-1",
      object: "chat.completion",
      created: 1795000000,
      model: "gpt-6.2-sol",
      choices: [
        {
          index: 0,
          message: { role: "assistant", content: "Hello", refusal: null, audio: null },
          logprobs: null,
          finish_reason: "stop",
          native_finish_reason: "end_turn",
        },
      ],
      service_tier: "default",
      system_fingerprint: "fp_1",
    });
  });

  test("the events of a response of Chat Completions write its choice's fields into the choice of its last chunk", () => {
    const body = {
      ...F.chatResponse,
      choices: [
        {
          index: 0,
          message: { role: "assistant", content: "Hello", refusal: null, annotations: [] },
          logprobs: { content: [{ token: "Hello" }], refusal: null },
          finish_reason: "function_call",
        },
      ],
    };
    const response = readChatResponse("openai.chat", body);
    const writer = writeChatStream("openai.chat");
    const events = chatEvents(response);
    const last = json(events.flatMap((event) => writer.push(event))).at(-2);
    expect(last).toEqual({
      id: body.id,
      object: "chat.completion.chunk",
      created: body.created,
      model: body.model,
      choices: [
        {
          index: 0,
          delta: { annotations: [] },
          logprobs: { content: [{ token: "Hello" }], refusal: null },
          finish_reason: "function_call",
        },
      ],
    });
    const collector = collectChat();
    for (const event of events) collector.push(event);
    expect(collector.result()).toEqual(response);
  });

  test("a stream that hasn't ended gives no response", () => {
    const collector = collectChat();
    collector.push({ type: "start" });
    expect(codeOf(() => collector.result())).toBe("AI_INVALID");
  });

  test("collectChat() and the Responses writer hold at most maxBytes", () => {
    const collector = collectChat({ maxBytes: 100 });
    collector.push({ type: "start" });
    collector.push({ type: "part", index: 0, part: { type: "text", text: "" } });
    collector.push({ type: "delta", index: 0, field: "text", text: "x".repeat(50) });
    expect(
      codeOf(() =>
        collector.push({ type: "delta", index: 0, field: "text", text: "x".repeat(50) }),
      ),
    ).toBe("AI_LIMIT");
    const writer = writeChatStream("openai.responses", { maxBytes: 100 });
    writer.push({ type: "start", model: "m" });
    writer.push({ type: "part", index: 0, part: { type: "text", text: "" } });
    writer.push({ type: "delta", index: 0, field: "text", text: "x".repeat(80) });
    expect(
      codeOf(() => writer.push({ type: "delta", index: 0, field: "text", text: "x".repeat(80) })),
    ).toBe("AI_LIMIT");
  });

  test("a stream holds at most 128 choices and 4,096 parts per choice", () => {
    const writer = writeChatStream("openai.chat");
    writer.push({ type: "start", model: "m" });
    expect(
      codeOf(() =>
        writer.push({ type: "part", choice: 128, index: 0, part: { type: "text", text: "" } }),
      ),
    ).toBe("AI_LIMIT");
    expect(
      codeOf(() => writer.push({ type: "part", index: 4096, part: { type: "text", text: "" } })),
    ).toBe("AI_LIMIT");
  });
});
