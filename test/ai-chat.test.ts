/**
 * Tests of the chat form's readers and writers, API by API: round trips through each API, through
 * the normalizer of the decision's Normalizations; values that a reader can't map, kept in the
 * extensions; structures that can't be read at all; and error bodies.
 *
 * @decision .agents/decisions/261128_013446-ai-chat-formats.md#tests
 * @decision .agents/decisions/261128_013446-ai-chat-formats.md#normalizations
 * @decision .agents/decisions/261128_012949-ai-api-formats.md#reading-and-writing
 */
import { describe, expect, test } from "bun:test";
import {
  type ChatApi,
  type ChatPart,
  type ChatResponse,
  readChatRequest,
  readChatResponse,
  readError,
  writeChatRequest,
  writeChatResponse,
  writeError,
} from "racku/ai";
import { RackError } from "../src/errors.ts";
import * as F from "./fixtures/ai/chat.ts";

function codeOf(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    if (error instanceof RackError) return error.code;
    throw error;
  }
  return "none";
}

const clone = <T>(value: T): T => structuredClone(value);

/** Applies the normalizations of the decision to a body of Chat Completions' requests. */
function normalizeChatRequest(body: typeof F.chatRequest): Record<string, unknown> {
  const result = clone(body) as Record<string, unknown> & { messages: Record<string, unknown>[] };
  for (const message of result.messages) {
    const content = message.content;
    // One plain text part is written as a string.
    if (
      Array.isArray(content) &&
      content.length === 1 &&
      content[0]?.type === "text" &&
      Object.keys(content[0]).length === 2
    ) {
      message.content = content[0].text;
    }
    // A refusal part of an assistant message's content is written as its refusal field.
    if (
      message.role === "assistant" &&
      Array.isArray(content) &&
      content.every((part) => part.type === "refusal")
    ) {
      message.content = null;
      message.refusal = content.map((part) => part.refusal).join("");
    }
  }
  return result;
}

/** Applies the normalizations of the decision to a body of Responses' requests. */
function normalizeResponsesRequest(body: typeof F.responsesRequest): Record<string, unknown> {
  const result = clone(body) as Record<string, unknown> & { input: Record<string, unknown>[] };
  for (const item of result.input) {
    const output = item.output;
    // The output of a call, one plain text part, is written as a string.
    if (
      Array.isArray(output) &&
      output.length === 1 &&
      output[0]?.type === "input_text" &&
      Object.keys(output[0]).length === 2
    ) {
      item.output = output[0].text;
    }
  }
  return result;
}

// @doc docs/reference/ai.md#anthropic-messages
// @doc docs/reference/ai.md#openai-chat-completions
// @doc docs/reference/ai.md#openai-responses
// @doc docs/guides/ai.md#reading-and-writing
// @doc docs/reference/ai.md#chat
// @doc docs/reference/ai.md#normalizations
// @doc docs/guides/ai.md#the-forms
describe("round trips through each API", () => {
  test("a request of Anthropic's Messages API comes back as it was", () => {
    const form = readChatRequest("anthropic.messages", F.anthropicRequest);
    expect(
      writeChatRequest("anthropic.messages", form, { anthropicVersion: "2023-06-01" }),
    ).toEqual(clone(F.anthropicRequest));
  });

  test("a response of Anthropic's Messages API comes back as it was", () => {
    const form = readChatResponse("anthropic.messages", F.anthropicResponse);
    expect(writeChatResponse("anthropic.messages", form)).toEqual(clone(F.anthropicResponse));
  });

  test("a request of Chat Completions comes back through its normalizations", () => {
    const form = readChatRequest("openai.chat", F.chatRequest);
    expect(writeChatRequest("openai.chat", form)).toEqual(normalizeChatRequest(F.chatRequest));
  });

  test("a response of Chat Completions comes back as it was", () => {
    const form = readChatResponse("openai.chat", F.chatResponse);
    expect(writeChatResponse("openai.chat", form)).toEqual(clone(F.chatResponse));
  });

  test("a request of Responses comes back through its normalizations", () => {
    const form = readChatRequest("openai.responses", F.responsesRequest);
    expect(writeChatRequest("openai.responses", form)).toEqual(
      normalizeResponsesRequest(F.responsesRequest),
    );
  });

  test("a response of Responses comes back as it was", () => {
    const form = readChatResponse("openai.responses", F.responsesResponse);
    expect(writeChatResponse("openai.responses", form)).toEqual(clone(F.responsesResponse));
  });

  test("a content string reads as one text part and writes back as a string", () => {
    for (const api of ["anthropic.messages", "openai.chat"] as const) {
      const body = { model: "m", max_tokens: 10, messages: [{ role: "user", content: "hi" }] };
      const form = readChatRequest(api, body);
      expect(form.messages[0]).toEqual({ role: "user", content: [{ type: "text", text: "hi" }] });
      const written = writeChatRequest(api, form);
      expect((written.messages as unknown[])[0]).toEqual({ role: "user", content: "hi" });
    }
    const responses = readChatRequest("openai.responses", { model: "m", input: "hi" });
    expect(writeChatRequest("openai.responses", responses)).toEqual({ model: "m", input: "hi" });
  });

  test("the deprecated max_tokens and a stop string of Chat Completions are normalized", () => {
    const form = readChatRequest("openai.chat", {
      model: "m",
      messages: [],
      max_tokens: 9,
      stop: "X",
    });
    expect(form.maxOutputTokens).toBe(9);
    expect(form.stop).toEqual(["X"]);
    expect(writeChatRequest("openai.chat", form)).toEqual({
      model: "m",
      messages: [],
      max_completion_tokens: 9,
      stop: ["X"],
    });
  });
});

// @doc docs/reference/ai.md#anthropic-messages
describe("Anthropic's Messages API", () => {
  test("its fields map to the form as the table says", () => {
    const form = readChatRequest("anthropic.messages", F.anthropicRequest);
    expect(form.model).toBe("claude-opus-5-5");
    expect(form.maxOutputTokens).toBe(4096);
    expect(form.stop).toEqual(["\n\nHuman:"]);
    expect([form.temperature, form.topP, form.topK]).toEqual([0.2, 0.9, 40]);
    expect(form.reasoning).toEqual({
      enabled: true,
      budgetTokens: 2048,
      summary: "auto",
      effort: "high",
    });
    expect(form.toolChoice).toEqual({ type: "required" });
    expect(form.parallelToolCalls).toBe(false);
    expect(form.userId).toBe("user-42");
    expect(form.system?.map((part) => part.type)).toEqual(["text", "text"]);
    expect(form.extensions?.["anthropic.messages"]).toEqual({
      output_config: { task_budget: { type: "tokens", total: 64000 } },
      service_tier: "auto",
    });
    const [user, assistant, results, system] = form.messages as unknown as {
      role: string;
      content: Record<string, unknown>[];
    }[];
    expect(user?.content.map((part) => part.type)).toEqual([
      "text",
      "image",
      "image",
      "file",
      "file",
      "file",
      "vendor",
    ]);
    expect(assistant?.content.map((part) => part.type)).toEqual([
      "reasoning",
      "reasoning",
      "text",
      "vendor",
      "tool_call",
    ]);
    expect(assistant?.content[4]).toEqual({
      type: "tool_call",
      id: "toolu_01",
      name: "get_weather",
      input: '{"city":"Paris","unit":"celsius"}',
    });
    expect(assistant?.content[2]).toMatchObject({
      citations: [{ type: "url", url: "https://weather.example/paris", citedText: "Sunny, 18°C" }],
    });
    expect(results?.content[0]).toEqual({
      type: "tool_result",
      id: "toolu_01",
      content: [{ type: "text", text: "18°C and sunny" }],
      error: false,
    });
    expect(system?.role).toBe("system");
    expect(form.tools?.[0]).toMatchObject({ type: "function", name: "get_weather", strict: true });
    expect(form.tools?.[1]?.type).toBe("vendor");
  });

  // @doc docs/reference/ai.md#usage
  test("the response's usage counts cache reads and writes as input", () => {
    const form = readChatResponse("anthropic.messages", F.anthropicResponse);
    expect(form.usage).toMatchObject({
      inputTokens: 2595,
      cacheWriteTokens: 100,
      cacheReadTokens: 400,
      outputTokens: 503,
    });
    expect(form.choices[0]?.stopReason).toBe("tool_calls");
  });
});

// @doc docs/reference/ai.md#openai-chat-completions
describe("OpenAI's Chat Completions API", () => {
  test("a run of tool messages reads into one user message", () => {
    const form = readChatRequest("openai.chat", F.chatRequest);
    const results = form.messages[4] as { role: string; content: { type: string; id: string }[] };
    expect(results.role).toBe("user");
    expect(results.content.map((part) => [part.type, part.id])).toEqual([
      ["tool_result", "call_1"],
      ["tool_result", "call_2"],
    ]);
  });

  test("custom tools read as freeform tools, with the grammar flat", () => {
    const form = readChatRequest("openai.chat", F.chatRequest);
    expect(form.tools?.[1]).toEqual({
      type: "freeform",
      name: "sql",
      description: "Run SQL",
      format: { type: "grammar", syntax: "lark", definition: "start: /.+/" },
    });
    const call = (form.messages[3] as { content: unknown[] }).content[1];
    expect(call).toEqual({
      type: "tool_call",
      id: "call_2",
      name: "sql",
      input: "SELECT 1",
      freeform: true,
    });
  });

  test("an effort turns reasoning on, and none off", () => {
    expect(
      readChatRequest("openai.chat", { messages: [], reasoning_effort: "high" }).reasoning,
    ).toEqual({ effort: "high", enabled: true });
    expect(
      readChatRequest("openai.chat", { messages: [], reasoning_effort: "none" }).reasoning,
    ).toEqual({ effort: "none", enabled: false });
  });

  test("annotations of a response are citations with their ranges", () => {
    const form = readChatResponse("openai.chat", F.chatResponse);
    expect(form.choices[0]?.content[0]).toEqual({
      type: "text",
      text: "Paris is sunny, per the forecast.",
      citations: [
        {
          type: "url",
          url: "https://weather.example/paris",
          title: "Paris weather",
          start: 0,
          end: 15,
        },
      ],
    });
    expect(form.usage).toMatchObject({
      inputTokens: 1117,
      cacheReadTokens: 1024,
      cacheWriteTokens: 0,
      reasoningTokens: 12,
    });
  });

  test("citations are written beside the empty list that an answer without annotations keeps", () => {
    const write = (form: ChatResponse) => writeChatResponse("openai.chat", form).choices;
    const message = { role: "assistant", content: "Sunny.", annotations: [] };
    const form = readChatResponse("openai.chat", { model: "m", choices: [{ message }] });
    expect(write(form)).toMatchObject([{ message }]);
    const text: ChatPart = {
      type: "text",
      text: "Sunny.",
      citations: [{ type: "url", url: "https://a" }],
    };
    const choice = { ...form.choices[0], content: [text] };
    const annotation = { type: "url_citation", url_citation: { url: "https://a" } };
    expect(write({ ...form, choices: [choice] })).toMatchObject([
      { message: { annotations: [annotation] } },
    ]);
    // Annotations of the answer's own win.
    const own = { message: { annotations: [{ type: "own" }] } };
    expect(
      write({ ...form, choices: [{ ...choice, extensions: { "openai.chat": own } }] }),
    ).toMatchObject([own]);
  });
});

// @doc docs/reference/ai.md#openai-responses
describe("OpenAI's Responses API", () => {
  test("items read into messages, with runs of calls and of their outputs", () => {
    const form = readChatRequest("openai.responses", F.responsesRequest);
    expect(form.system).toEqual([{ type: "text", text: "You are a helpful assistant." }]);
    const kinds = form.messages.map((message) =>
      "role" in message
        ? `${message.role}:${message.content.map((part) => part.type).join(",")}`
        : `vendor`,
    );
    expect(kinds).toEqual([
      "developer:text",
      "user:text,image,image,file,file",
      "assistant:reasoning,text,tool_call,tool_call",
      "user:tool_result,tool_result",
      "vendor",
      "assistant:text",
      "vendor",
    ]);
  });

  // @doc docs/reference/ai.md#stop-reasons
  test("the stop reason comes from the status and the calls", () => {
    const form = readChatResponse("openai.responses", F.responsesResponse);
    expect(form.choices[0]?.stopReason).toBe("tool_calls");
    const incomplete = readChatResponse("openai.responses", {
      ...F.responsesResponse,
      status: "incomplete",
      incomplete_details: { reason: "max_output_tokens" },
      output: [],
    });
    expect(incomplete.choices[0]?.stopReason).toBe("max_tokens");
  });
});

// @doc docs/guides/ai.md#reading-and-writing
describe("what readers can't map", () => {
  test("a field of a type that the reader can't map stays in the extensions and goes back unchanged", () => {
    const body = {
      model: "m",
      max_tokens: "100",
      messages: [{ role: "user", content: "hi" }],
      temperature: "warm",
    };
    const form = readChatRequest("anthropic.messages", body);
    expect(form.maxOutputTokens).toBeUndefined();
    expect(form.extensions?.["anthropic.messages"]).toEqual({
      max_tokens: "100",
      temperature: "warm",
    });
    expect(
      writeChatRequest("anthropic.messages", form, {
        fallback: (item) => (item.kind === "required" ? { replace: 1 } : undefined),
      }),
    ).toEqual({ ...body, max_tokens: "100" });
  });

  test("a block of a type that the reader doesn't know is a vendor item, and goes back as it was", () => {
    const block = { type: "container_upload", file_id: "file_1", extra: { nested: [1, 2] } };
    const body = { model: "m", max_tokens: 5, messages: [{ role: "user", content: [block] }] };
    const form = readChatRequest("anthropic.messages", body);
    expect((form.messages[0] as { content: unknown[] }).content[0]).toEqual({
      type: "vendor",
      api: "anthropic.messages",
      value: block,
    });
    expect(writeChatRequest("anthropic.messages", form)).toEqual(body);
  });

  test("a stop reason that a vendor added stays in the extensions", () => {
    const body = { ...F.anthropicResponse, stop_reason: "new_reason" };
    const form = readChatResponse("anthropic.messages", body);
    expect(form.choices[0]?.stopReason).toBeUndefined();
    expect(writeChatResponse("anthropic.messages", form)).toEqual(clone(body));
  });

  test("base64 that doesn't decode keeps its block whole, as a vendor item", () => {
    const block = {
      type: "image",
      source: { type: "base64", media_type: "image/png", data: "%%%" },
    };
    const form = readChatRequest("anthropic.messages", {
      model: "m",
      max_tokens: 5,
      messages: [{ role: "user", content: [block] }],
    });
    expect((form.messages[0] as { content: { type: string }[] }).content[0]?.type).toBe("vendor");
  });

  test("a body that isn't the structure of the API fails with AI_INVALID", () => {
    const apis: ChatApi[] = ["anthropic.messages", "openai.chat", "openai.responses"];
    for (const api of apis) {
      expect(codeOf(() => readChatRequest(api, "text"))).toBe("AI_INVALID");
      expect(codeOf(() => readChatRequest(api, null))).toBe("AI_INVALID");
      expect(codeOf(() => readChatResponse(api, []))).toBe("AI_INVALID");
    }
    expect(codeOf(() => readChatRequest("anthropic.messages", { messages: "no" }))).toBe(
      "AI_INVALID",
    );
    expect(codeOf(() => readChatRequest("openai.responses", { input: 5 }))).toBe("AI_INVALID");
    expect(codeOf(() => readChatRequest("nope" as ChatApi, {}))).toBe("AI_INVALID");
  });

  test("vendor values nested deeper than 64 levels fail with AI_LIMIT", () => {
    let deep: unknown = 1;
    for (let i = 0; i < 70; i++) deep = { deep };
    expect(codeOf(() => readChatRequest("openai.chat", { messages: [], deep }))).toBe("AI_LIMIT");
  });
});

// @doc docs/reference/ai.md#errors-of-the-chat-apis
// @doc docs/guides/ai.md#errors
describe("errors", () => {
  test("Anthropic's error body reads into the error form and writes back", () => {
    const error = readError("anthropic.messages", F.anthropicError.body, F.anthropicError.status);
    expect(error).toEqual({
      message: "Overloaded",
      type: "overloaded",
      status: 529,
      extensions: { "anthropic.messages": { request_id: "req_011CSHoEeqs5C35K2UUqR7Fy" } },
    });
    expect(writeError("anthropic.messages", error)).toEqual({
      status: 529,
      body: clone(F.anthropicError.body),
    });
  });

  test("OpenAI's error body reads into the error form and writes back", () => {
    for (const api of ["openai.chat", "openai.responses"]) {
      const error = readError(api, F.openaiError.body, F.openaiError.status);
      expect(error).toEqual({
        message: "Rate limit reached",
        type: "rate_limit",
        code: "rate_limit_exceeded",
        status: 429,
      });
      expect(writeError(api, error)).toEqual({ status: 429, body: clone(F.openaiError.body) });
    }
  });

  test("an error crosses vendors with the status that the target gives its type", () => {
    const overloaded = readError("anthropic.messages", F.anthropicError.body, 529);
    expect(writeError("openai.chat", overloaded)).toEqual({
      status: 503,
      body: {
        error: {
          message: "Overloaded",
          type: "service_unavailable_error",
          param: null,
          code: null,
        },
      },
    });
    const limited = readError("openai.chat", F.openaiError.body, 429);
    expect(writeError("anthropic.messages", limited)).toEqual({
      status: 429,
      body: { type: "error", error: { type: "rate_limit_error", message: "Rate limit reached" } },
    });
  });

  test("an error without a type of its own takes one from its status", () => {
    expect(readError("openai.chat", { error: { message: "no" } }, 401).type).toBe("authentication");
    expect(readError("openai.chat", "Unauthorized", 401)).toEqual({
      message: "Unauthorized",
      type: "authentication",
      status: 401,
    });
    expect(codeOf(() => readError("nope", {}))).toBe("AI_INVALID");
  });
});

// @doc docs/guides/ai.md#reading-and-writing
test("vendor values named after properties of Object.prototype read as values a reader can't map", () => {
  for (const name of ["constructor", "__proto__", "toString", "hasOwnProperty"]) {
    const error = readError("openai.chat", { error: { message: "m", type: name } }, 400);
    expect(error.type).toBe("invalid_request");
    expect(
      readError("anthropic.messages", { type: "error", error: { type: name, message: "m" } }).type,
    ).toBe(undefined);
    const response = readChatResponse("anthropic.messages", {
      id: "msg_1",
      type: "message",
      role: "assistant",
      model: "m",
      content: [{ type: "text", text: "hi" }],
      stop_reason: name,
      stop_sequence: null,
      usage: { input_tokens: 1, output_tokens: 1 },
    });
    expect(response.choices[0]?.stopReason).toBeUndefined();
  }
});
