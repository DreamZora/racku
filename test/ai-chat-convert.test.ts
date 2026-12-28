/**
 * Tests of conversions between the chat APIs, and of the fallback: every item of the decision's
 * list of what fails or drops reaches the fallback with its default, and each answer does what the
 * decision says.
 *
 * @decision .agents/decisions/261128_013446-ai-chat-formats.md#what-fails-without-a-fallback
 * @decision .agents/decisions/261128_012949-ai-api-formats.md#equivalents-and-fallbacks
 * @decision .agents/decisions/261128_012949-ai-api-formats.md#trust
 */
import { describe, expect, test } from "bun:test";
import {
  type ChatApi,
  type ChatMessage,
  type ChatPart,
  type ChatRequest,
  type ChatResponse,
  convertChatRequest,
  convertChatResponse,
  dropExtensions,
  type Fallback,
  readChatRequest,
  type Unmapped,
  type VendorItem,
  writeChatRequest,
  writeChatResponse,
} from "racku/ai";
import { RackError } from "../src/errors.ts";

function failure(run: () => unknown): RackError {
  try {
    run();
  } catch (error) {
    if (error instanceof RackError) return error;
    throw error;
  }
  throw new Error("expected a RackError");
}

/** Writes a form and records every unmapped item that reaches the fallback, answering `undefined`. */
function record(
  api: ChatApi,
  form: ChatRequest | ChatResponse,
  kind: "request" | "response" = "request",
  options = {},
) {
  const items: Pick<Unmapped, "kind" | "path" | "otherwise">[] = [];
  const fallback = (item: Unmapped) => {
    items.push({ kind: item.kind, path: item.path, otherwise: item.otherwise });
    return undefined;
  };
  let code: string | undefined;
  try {
    if (kind === "request") writeChatRequest(api, form as ChatRequest, { fallback, ...options });
    else writeChatResponse(api, form as ChatResponse, { fallback, ...options });
  } catch (error) {
    if (!(error instanceof RackError)) throw error;
    code = error.code;
  }
  return { items, code };
}

const conversation = {
  model: "claude-opus-5-5",
  max_tokens: 1024,
  system: "You are terse.",
  messages: [
    {
      role: "user",
      content: [
        { type: "text", text: "Weather in Paris?" },
        { type: "image", source: { type: "url", url: "https://example.com/p.png" } },
      ],
    },
    {
      role: "assistant",
      content: [
        { type: "text", text: "Checking." },
        { type: "tool_use", id: "toolu_1", name: "get_weather", input: { city: "Paris" } },
        { type: "tool_use", id: "toolu_2", name: "get_time", input: {} },
      ],
    },
    {
      role: "user",
      content: [
        { type: "tool_result", tool_use_id: "toolu_1", content: "sunny" },
        { type: "tool_result", tool_use_id: "toolu_2", content: "noon" },
      ],
    },
  ],
  tools: [
    {
      name: "get_weather",
      description: "Weather",
      input_schema: { type: "object", properties: { city: { type: "string" } } },
    },
  ],
};

// @doc docs/guides/ai.md#equivalents-and-fallbacks
// @doc docs/reference/ai.md#anthropic-messages
// @doc docs/reference/ai.md#openai-chat-completions
// @doc docs/reference/ai.md#openai-responses
describe("conversions between the chat APIs", () => {
  test("a conversation with parallel tool calls converts from Anthropic to Chat Completions and back", () => {
    const chat = convertChatRequest("anthropic.messages", "openai.chat", conversation);
    expect(chat).toEqual({
      model: "claude-opus-5-5",
      messages: [
        { role: "system", content: "You are terse." },
        {
          role: "user",
          content: [
            { type: "text", text: "Weather in Paris?" },
            { type: "image_url", image_url: { url: "https://example.com/p.png" } },
          ],
        },
        {
          role: "assistant",
          content: "Checking.",
          tool_calls: [
            {
              id: "toolu_1",
              type: "function",
              function: { name: "get_weather", arguments: '{"city":"Paris"}' },
            },
            { id: "toolu_2", type: "function", function: { name: "get_time", arguments: "{}" } },
          ],
        },
        { role: "tool", content: "sunny", tool_call_id: "toolu_1" },
        { role: "tool", content: "noon", tool_call_id: "toolu_2" },
      ],
      max_completion_tokens: 1024,
      tools: [
        {
          type: "function",
          function: {
            name: "get_weather",
            description: "Weather",
            parameters: { type: "object", properties: { city: { type: "string" } } },
          },
        },
      ],
    });
    // Both tool results come back in one user message, as Anthropic wants them.
    expect(convertChatRequest("openai.chat", "anthropic.messages", chat)).toEqual(conversation);
  });

  test("the conversation converts to Responses, and Responses converts back to Anthropic", () => {
    const responses = convertChatRequest("anthropic.messages", "openai.responses", conversation);
    expect(responses).toEqual({
      model: "claude-opus-5-5",
      instructions: "You are terse.",
      input: [
        {
          role: "user",
          content: [
            { type: "input_text", text: "Weather in Paris?" },
            { type: "input_image", detail: "auto", image_url: "https://example.com/p.png" },
          ],
        },
        { role: "assistant", content: "Checking." },
        {
          type: "function_call",
          call_id: "toolu_1",
          name: "get_weather",
          arguments: '{"city":"Paris"}',
        },
        { type: "function_call", call_id: "toolu_2", name: "get_time", arguments: "{}" },
        { type: "function_call_output", call_id: "toolu_1", output: "sunny" },
        { type: "function_call_output", call_id: "toolu_2", output: "noon" },
      ],
      max_output_tokens: 1024,
      tools: [
        {
          type: "function",
          name: "get_weather",
          description: "Weather",
          parameters: { type: "object", properties: { city: { type: "string" } } },
        },
      ],
    });
    const back = convertChatRequest("openai.responses", "anthropic.messages", responses, {
      fallback: (item) => (item.path.endsWith(".detail") ? "drop" : undefined),
    });
    expect(back).toEqual(conversation);
  });

  test("reasoning of another API drops, and the rest of the turn stays one message", () => {
    const body = {
      model: "gpt-6.2-astra",
      input: [
        { role: "user", content: "Hi" },
        { type: "reasoning", id: "rs_1", summary: [], encrypted_content: "e" },
        {
          type: "message",
          id: "msg_1",
          role: "assistant",
          status: "completed",
          content: [{ type: "output_text", text: "Hello", annotations: [] }],
        },
        { type: "function_call", id: "fc_1", call_id: "call_1", name: "f", arguments: "{}" },
      ],
    };
    const { items } = record("anthropic.messages", {
      ...readChatRequest("openai.responses", body),
      maxOutputTokens: 100,
    });
    expect(items).toContainEqual({
      kind: "item",
      path: "messages[1].content[0]",
      otherwise: "drop",
    });
    const anthropic = convertChatRequest("openai.responses", "anthropic.messages", body, {
      fallback: (item) => (item.kind === "required" ? { replace: 100 } : "drop"),
    });
    expect(anthropic.messages).toEqual([
      { role: "user", content: "Hi" },
      {
        role: "assistant",
        content: [
          { type: "text", text: "Hello" },
          { type: "tool_use", id: "call_1", name: "f", input: {} },
        ],
      },
    ]);
  });

  test("leading system and developer messages become Anthropic's system, later ones messages of the role system", () => {
    const chat = {
      model: "m",
      max_completion_tokens: 10,
      messages: [
        { role: "developer", content: "Rule one." },
        { role: "system", content: "Rule two." },
        { role: "user", content: "Hi" },
        { role: "system", content: "Be brief now." },
      ],
    };
    expect(convertChatRequest("openai.chat", "anthropic.messages", chat)).toEqual({
      model: "m",
      max_tokens: 10,
      system: [
        { type: "text", text: "Rule one." },
        { type: "text", text: "Rule two." },
      ],
      messages: [
        { role: "user", content: "Hi" },
        { role: "system", content: "Be brief now." },
      ],
    });
  });

  test("efforts map between the vendors, and OpenAI's effort turns Anthropic's thinking on", () => {
    const anthropic = (effort: string) =>
      convertChatRequest("openai.chat", "anthropic.messages", {
        model: "m",
        max_completion_tokens: 5,
        messages: [],
        reasoning_effort: effort,
      });
    expect(anthropic("high")).toMatchObject({
      thinking: { type: "adaptive" },
      output_config: { effort: "high" },
    });
    expect(anthropic("minimal")).toMatchObject({
      thinking: { type: "adaptive" },
      output_config: { effort: "low" },
    });
    expect(anthropic("none")).toMatchObject({ thinking: { type: "disabled" } });
    expect(anthropic("none").output_config).toBeUndefined();
    const chat = convertChatRequest("anthropic.messages", "openai.chat", {
      model: "m",
      max_tokens: 5,
      messages: [],
      thinking: { type: "disabled" },
    });
    expect(chat.reasoning_effort).toBe("none");
    const max = convertChatRequest("anthropic.messages", "openai.responses", {
      model: "m",
      max_tokens: 5,
      messages: [],
      output_config: { effort: "max" },
    });
    expect(max.reasoning).toEqual({ effort: "max" });
  });

  test("fields that Chat Completions and Responses share pass between their extensions", () => {
    const responses = convertChatRequest("openai.chat", "openai.responses", {
      model: "m",
      messages: [{ role: "user", content: "hi" }],
      store: false,
      metadata: { a: "b" },
      prompt_cache_key: "k",
      seed: 3,
    });
    expect(responses).toEqual({
      model: "m",
      input: "hi",
      store: false,
      metadata: { a: "b" },
      prompt_cache_key: "k",
    });
  });

  test("the results of a freeform call and of a function's go to Responses as the outputs of each", () => {
    const { input } = convertChatRequest("openai.chat", "openai.responses", {
      model: "m",
      messages: [
        {
          role: "assistant",
          tool_calls: [
            { id: "a", type: "custom", custom: { name: "patch", input: "+ x" } },
            { id: "b", type: "function", function: { name: "look", arguments: "{}" } },
          ],
        },
        { role: "tool", tool_call_id: "a", content: "patched" },
        { role: "tool", tool_call_id: "b", content: "seen" },
      ],
    });
    expect(input).toEqual([
      { type: "custom_tool_call", call_id: "a", name: "patch", input: "+ x" },
      { type: "function_call", call_id: "b", name: "look", arguments: "{}" },
      { type: "custom_tool_call_output", call_id: "a", output: "patched" },
      { type: "function_call_output", call_id: "b", output: "seen" },
    ]);
  });

  test("the last call with a result's id, as it is written, gives the result its type at Responses", () => {
    const value = { type: "custom_tool_call", call_id: "a", name: "patch", input: "+ x" };
    const own: VendorItem = { type: "vendor", api: "openai.responses", value };
    const unknown: VendorItem = { type: "vendor", api: "test.api", value };
    const fn: ChatPart = { type: "tool_call", id: "a", name: "patch", input: "{}" };
    const freeform: ChatPart = { ...fn, freeform: true };
    const said = (...content: ChatPart[]): ChatMessage => ({ role: "assistant", content });
    const typeOf = (before: ChatMessage | VendorItem, fallback?: Fallback, type?: string) => {
      const extensions = { "openai.responses": { ...(type && { type }) } };
      const result: ChatPart = { type: "tool_result", id: "a", content: [], extensions };
      const messages = [before, { role: "user" as const, content: [result] }];
      const body = writeChatRequest("openai.responses", { model: "m", messages }, { fallback });
      return (body.input as { type: string }[]).at(-1)?.type;
    };
    const [custom, plain] = ["custom_tool_call_output", "function_call_output"];
    expect(typeOf(said())).toBe(plain);
    expect(typeOf(said({ ...freeform, id: "b" }))).toBe(plain);
    expect(typeOf(said(freeform, fn))).toBe(plain);
    expect(typeOf(said(fn, freeform))).toBe(custom);
    // Calls that a vendor item or a fallback gives count too.
    expect(typeOf(own)).toBe(custom);
    expect(typeOf(said(own))).toBe(custom);
    expect(typeOf(unknown, () => ({ raw: value }))).toBe(custom);
    expect(typeOf(said(unknown), () => ({ replace: freeform }))).toBe(custom);
    // The type that the result kept of Responses comes first.
    expect(typeOf(said(freeform), undefined, plain)).toBe(plain);
    expect(typeOf(said(), undefined, custom)).toBe(custom);
  });

  // @doc docs/reference/ai.md#stop-reasons
  // @doc docs/reference/ai.md#usage
  test("a response converts between the APIs with its text, calls, citations, and usage", () => {
    const anthropic = {
      id: "msg_1",
      type: "message",
      role: "assistant",
      model: "claude-opus-5-5",
      content: [
        {
          type: "text",
          text: "Sunny. ",
          citations: [
            {
              type: "web_search_result_location",
              url: "https://w.example",
              title: "W",
              cited_text: "Sunny",
              encrypted_index: "x",
            },
          ],
        },
        { type: "text", text: "Anything else?" },
        { type: "tool_use", id: "toolu_1", name: "save", input: { note: "sunny" } },
      ],
      stop_reason: "tool_use",
      stop_sequence: null,
      usage: {
        input_tokens: 10,
        cache_creation_input_tokens: 2,
        cache_read_input_tokens: 3,
        output_tokens: 7,
      },
    };
    const chat = convertChatResponse("anthropic.messages", "openai.chat", anthropic, {
      fallback: () => "drop",
    });
    expect(chat).toMatchObject({
      id: "msg_1",
      object: "chat.completion",
      model: "claude-opus-5-5",
      choices: [
        {
          index: 0,
          message: {
            role: "assistant",
            content: "Sunny. Anything else?",
            refusal: null,
            annotations: [
              {
                type: "url_citation",
                url_citation: {
                  url: "https://w.example",
                  title: "W",
                  start_index: 0,
                  end_index: 7,
                },
              },
            ],
            tool_calls: [
              {
                id: "toolu_1",
                type: "function",
                function: { name: "save", arguments: '{"note":"sunny"}' },
              },
            ],
          },
          logprobs: null,
          finish_reason: "tool_calls",
        },
      ],
      usage: {
        prompt_tokens: 15,
        completion_tokens: 7,
        total_tokens: 22,
        prompt_tokens_details: { cached_tokens: 3, cache_write_tokens: 2 },
      },
    });
    const responses = convertChatResponse("openai.chat", "openai.responses", chat);
    expect(responses).toMatchObject({
      object: "response",
      status: "completed",
      model: "claude-opus-5-5",
      output: [
        {
          type: "message",
          role: "assistant",
          status: "completed",
          content: [
            {
              type: "output_text",
              text: "Sunny. Anything else?",
              annotations: [
                { type: "url_citation", url: "https://w.example", start_index: 0, end_index: 7 },
              ],
            },
          ],
        },
        {
          type: "function_call",
          call_id: "toolu_1",
          name: "save",
          arguments: '{"note":"sunny"}',
          status: "completed",
        },
      ],
      usage: {
        input_tokens: 15,
        output_tokens: 7,
        total_tokens: 22,
        input_tokens_details: { cached_tokens: 3, cache_write_tokens: 2 },
      },
    });
    const again = convertChatResponse("openai.responses", "anthropic.messages", responses, {
      fallback: () => "drop",
    });
    expect(again).toMatchObject({
      type: "message",
      model: "claude-opus-5-5",
      content: [
        { type: "text", text: "Sunny. Anything else?" },
        { type: "tool_use", id: "toolu_1", name: "save", input: { note: "sunny" } },
      ],
      stop_reason: "tool_use",
      usage: {
        input_tokens: 10,
        cache_creation_input_tokens: 2,
        cache_read_input_tokens: 3,
        output_tokens: 7,
      },
    });
  });
});

// @doc docs/reference/ai.md#what-fails-without-a-fallback
// @doc docs/guides/ai.md#equivalents-and-fallbacks
describe("what has no equivalent, and its default", () => {
  const user = (
    ...content: ChatRequest["messages"][number] extends infer M
      ? M extends { content: infer C }
        ? C extends unknown[]
          ? C
          : never
        : never
      : never
  ) => ({ role: "user", content }) as ChatRequest["messages"][number];
  const base: ChatRequest = { model: "m", maxOutputTokens: 10, messages: [] };

  test("for Anthropic", () => {
    const form: ChatRequest = {
      ...base,
      messages: [
        user(
          {
            type: "audio",
            source: { type: "data", data: new Uint8Array([1]), mediaType: "audio/wav" },
          },
          { type: "file", source: { type: "file", id: "file-x", vendor: "openai" } },
          { type: "text", text: "cited", citations: [{ type: "url", url: "https://a" }] },
          { type: "image", source: { type: "url", url: "https://i" }, detail: "high" },
          { type: "vendor", api: "openai.chat", value: { type: "x" } },
        ),
        {
          role: "assistant",
          content: [
            { type: "refusal", text: "no" },
            { type: "tool_call", id: "c1", name: "sql", input: "SELECT", freeform: true },
            { type: "tool_call", id: "c2", name: "f", input: "not json" },
            { type: "reasoning", api: "openai.responses", encrypted: "e" },
            { type: "file", source: { type: "url", url: "https://f" } },
          ],
        },
      ],
      tools: [
        { type: "freeform", name: "sql" },
        { type: "vendor", api: "openai.responses", value: { type: "web_search" } },
      ],
      temperature: 0.5,
      topK: 3,
      output: { format: { type: "json" }, verbosity: "low" },
      extensions: {
        "openai.responses": {
          previous_response_id: "resp_1",
          conversation: "c",
          prompt: { id: "p" },
          background: true,
          background_options: {},
          store: false,
        },
        "openai.chat": {
          n: 2,
          modalities: ["text", "audio"],
          audio: { voice: "x" },
          web_search_options: {},
          seed: 1,
        },
      },
    };
    const { items, code } = record("anthropic.messages", form);
    expect(code).toBe("AI_UNMAPPED");
    expect(items).toEqual(
      expect.arrayContaining([
        { kind: "item", path: "messages[0].content[0]", otherwise: "fail" },
        { kind: "item", path: "messages[0].content[1]", otherwise: "fail" },
        { kind: "field", path: "messages[0].content[2].citations", otherwise: "drop" },
        { kind: "field", path: "messages[0].content[3].detail", otherwise: "drop" },
        { kind: "item", path: "messages[0].content[4]", otherwise: "fail" },
        { kind: "item", path: "messages[1].content[0]", otherwise: "fail" },
        { kind: "item", path: "messages[1].content[1]", otherwise: "fail" },
        { kind: "item", path: "messages[1].content[2]", otherwise: "fail" },
        { kind: "item", path: "messages[1].content[3]", otherwise: "drop" },
        { kind: "item", path: "messages[1].content[4]", otherwise: "fail" },
        { kind: "item", path: "tools[0]", otherwise: "fail" },
        { kind: "item", path: "tools[1]", otherwise: "fail" },
        { kind: "field", path: "temperature", otherwise: "drop" },
        { kind: "field", path: "topK", otherwise: "drop" },
        { kind: "field", path: "output.format", otherwise: "fail" },
        { kind: "field", path: "output.verbosity", otherwise: "drop" },
        {
          kind: "extension",
          path: 'extensions["openai.responses"].previous_response_id',
          otherwise: "fail",
        },
        {
          kind: "extension",
          path: 'extensions["openai.responses"].conversation',
          otherwise: "fail",
        },
        { kind: "extension", path: 'extensions["openai.responses"].prompt', otherwise: "fail" },
        { kind: "extension", path: 'extensions["openai.responses"].background', otherwise: "fail" },
        {
          kind: "extension",
          path: 'extensions["openai.responses"].background_options',
          otherwise: "fail",
        },
        { kind: "extension", path: 'extensions["openai.responses"].store', otherwise: "drop" },
        { kind: "extension", path: 'extensions["openai.chat"].n', otherwise: "fail" },
        { kind: "extension", path: 'extensions["openai.chat"].modalities', otherwise: "fail" },
        { kind: "extension", path: 'extensions["openai.chat"].audio', otherwise: "fail" },
        {
          kind: "extension",
          path: 'extensions["openai.chat"].web_search_options',
          otherwise: "fail",
        },
        { kind: "extension", path: 'extensions["openai.chat"].seed', otherwise: "drop" },
      ]),
    );
    // With version 2023-06-01, sampling parameters and the citations of user text have equivalents.
    const older = record("anthropic.messages", form, "request", { anthropicVersion: "2023-06-01" });
    expect(older.items.map((item) => item.path)).not.toContain("temperature");
    expect(older.items.map((item) => item.path)).not.toContain("messages[0].content[2].citations");
    expect(older.items.map((item) => item.path)).not.toContain("messages[1].content[4]");
  });

  test("fields that Anthropic requires are items of the kind required", () => {
    const { items, code } = record("anthropic.messages", { messages: [] });
    expect(code).toBe("AI_UNMAPPED");
    expect(items).toEqual([
      { kind: "required", path: "model", otherwise: "fail" },
      { kind: "required", path: "maxOutputTokens", otherwise: "fail" },
    ]);
    const body = writeChatRequest(
      "anthropic.messages",
      { messages: [] },
      {
        fallback: (item) =>
          item.path === "model" ? { replace: "claude-opus-5-5" } : { raw: { max_tokens: 64 } },
      },
    );
    expect(body).toEqual({ model: "claude-opus-5-5", max_tokens: 64, messages: [] });
  });

  test("an n of 1 and text alone as modalities drop, since they say nothing more than the default", () => {
    const form: ChatRequest = {
      ...base,
      extensions: { "openai.chat": { n: 1, modalities: ["text"] } },
    };
    expect(record("anthropic.messages", form).items).toEqual([
      { kind: "extension", path: 'extensions["openai.chat"].n', otherwise: "drop" },
      { kind: "extension", path: 'extensions["openai.chat"].modalities', otherwise: "drop" },
    ]);
  });

  test("for Chat Completions", () => {
    const form: ChatRequest = {
      ...base,
      messages: [
        { role: "system", content: [{ type: "image", source: { type: "url", url: "https://i" } }] },
        user(
          { type: "file", source: { type: "file", id: "file_a", vendor: "anthropic" } },
          { type: "file", source: { type: "text", text: "notes" } },
          {
            type: "tool_result",
            id: "c1",
            content: [{ type: "image", source: { type: "url", url: "https://i" } }],
            error: true,
          },
        ),
      ],
      topK: 2,
      reasoning: { budgetTokens: 100, summary: "auto" },
      extensions: {
        "anthropic.messages": {
          mcp_servers: [],
          container: "c",
          thread: {},
          cache_control: { type: "ephemeral" },
        },
      },
    };
    const { items, code } = record("openai.chat", form);
    expect(code).toBe("AI_UNMAPPED");
    expect(items).toEqual(
      expect.arrayContaining([
        { kind: "item", path: "messages[0].content[0]", otherwise: "fail" },
        { kind: "item", path: "messages[1].content[0]", otherwise: "fail" },
        { kind: "item", path: "messages[1].content[1]", otherwise: "fail" },
        { kind: "item", path: "messages[1].content[2].content[0]", otherwise: "fail" },
        { kind: "field", path: "messages[1].content[2].error", otherwise: "drop" },
        { kind: "field", path: "topK", otherwise: "drop" },
        { kind: "field", path: "reasoning.budgetTokens", otherwise: "drop" },
        { kind: "field", path: "reasoning.summary", otherwise: "drop" },
        {
          kind: "extension",
          path: 'extensions["anthropic.messages"].mcp_servers',
          otherwise: "fail",
        },
        {
          kind: "extension",
          path: 'extensions["anthropic.messages"].container',
          otherwise: "fail",
        },
        { kind: "extension", path: 'extensions["anthropic.messages"].thread', otherwise: "fail" },
        {
          kind: "extension",
          path: 'extensions["anthropic.messages"].cache_control',
          otherwise: "drop",
        },
      ]),
    );
  });

  test("for Responses", () => {
    const form: ChatRequest = {
      ...base,
      messages: [
        user({
          type: "audio",
          source: { type: "data", data: new Uint8Array([1]), mediaType: "audio/wav" },
        }),
      ],
      stop: ["END"],
    };
    expect(record("openai.responses", form)).toEqual({
      code: "AI_UNMAPPED",
      items: [
        { kind: "item", path: "messages[0].content[0]", otherwise: "fail" },
        { kind: "field", path: "stop", otherwise: "fail" },
      ],
    });
  });

  test("for responses: pause, more choices than one, an error, and a stop sequence", () => {
    const response: ChatResponse = {
      model: "m",
      choices: [
        { content: [{ type: "text", text: "a" }], stopReason: "pause", stopSequence: "X" },
        { content: [{ type: "text", text: "b" }] },
      ],
      error: { message: "failed" },
    };
    expect(record("openai.chat", response, "response")).toEqual({
      code: "AI_UNMAPPED",
      items: [
        { kind: "field", path: "choices[0].stopReason", otherwise: "fail" },
        { kind: "field", path: "choices[0].stopSequence", otherwise: "drop" },
        { kind: "field", path: "error", otherwise: "fail" },
      ],
    });
    expect(record("openai.responses", response, "response").items).toEqual(
      expect.arrayContaining([
        { kind: "field", path: "choices[0].stopReason", otherwise: "fail" },
        { kind: "item", path: "choices[1]", otherwise: "fail" },
      ]),
    );
    expect(record("anthropic.messages", response, "response").items).toEqual(
      expect.arrayContaining([
        { kind: "item", path: "choices[1]", otherwise: "fail" },
        { kind: "field", path: "error", otherwise: "fail" },
      ]),
    );
  });
});

// @doc docs/guides/ai.md#equivalents-and-fallbacks
describe("the answers of a fallback", () => {
  const audio: ChatRequest = {
    model: "m",
    maxOutputTokens: 5,
    messages: [
      {
        role: "user",
        content: [
          {
            type: "audio",
            source: { type: "data", data: new Uint8Array([1]), mediaType: "audio/wav" },
          },
        ],
      },
    ],
  };

  test("without a fallback, items that fail end the write with AI_UNMAPPED, listing each", () => {
    const error = failure(() => writeChatRequest("anthropic.messages", audio));
    expect(error.code).toBe("AI_UNMAPPED");
    expect(error.data).toEqual({
      api: "anthropic.messages",
      items: [{ kind: "item", path: "messages[0].content[0]" }],
    });
  });

  test('"drop" leaves an item out', () => {
    expect(
      writeChatRequest("anthropic.messages", audio, { fallback: () => "drop" }).messages,
    ).toEqual([{ role: "user", content: [] }]);
  });

  test("{ replace } writes another value of the form in the item's place", () => {
    const body = writeChatRequest("anthropic.messages", audio, {
      fallback: () => ({ replace: { type: "text", text: "[audio]" } }),
    });
    expect(body.messages).toEqual([{ role: "user", content: [{ type: "text", text: "[audio]" }] }]);
  });

  test("a replacement without an equivalent fails, and the fallback isn't asked twice", () => {
    let calls = 0;
    const error = failure(() =>
      writeChatRequest("anthropic.messages", audio, {
        fallback: () => {
          calls++;
          return { replace: { type: "audio", source: { type: "url", url: "https://a" } } };
        },
      }),
    );
    expect(error.code).toBe("AI_UNMAPPED");
    expect(calls).toBe(1);
  });

  test("{ raw } writes vendor JSON in the item's place, and merges fields for a field", () => {
    const body = writeChatRequest(
      "anthropic.messages",
      { ...audio, topK: 5 },
      {
        fallback: (item) =>
          item.kind === "item"
            ? { raw: { type: "text", text: "[audio clip]" } }
            : item.kind === "field"
              ? { raw: { top_k: 6 } }
              : undefined,
        anthropicVersion: "2026-10-21",
      },
    );
    expect(body).toEqual({
      model: "m",
      max_tokens: 5,
      messages: [{ role: "user", content: [{ type: "text", text: "[audio clip]" }] }],
      top_k: 6,
    });
  });

  test("an exception of the fallback reaches the caller as it is", () => {
    const boom = new Error("boom");
    expect(() =>
      writeChatRequest("anthropic.messages", audio, {
        fallback: () => {
          throw boom;
        },
      }),
    ).toThrow(boom);
  });

  test("a promise or another answer fails with AI_INVALID", () => {
    const promise = () => Promise.resolve("drop") as never;
    expect(
      failure(() => writeChatRequest("anthropic.messages", audio, { fallback: promise })).code,
    ).toBe("AI_INVALID");
    expect(
      failure(() =>
        writeChatRequest("anthropic.messages", audio, { fallback: () => "keep" as never }),
      ).code,
    ).toBe("AI_INVALID");
    expect(
      failure(() =>
        writeChatRequest("anthropic.messages", audio, {
          fallback: () => ({ replace: 1, raw: 2 }) as never,
        }),
      ).code,
    ).toBe("AI_INVALID");
  });

  test("AI_UNMAPPED lists at most 100 items, and the number of the others", () => {
    const many: ChatRequest = {
      model: "m",
      maxOutputTokens: 5,
      messages: [
        {
          role: "user",
          content: Array.from({ length: 130 }, () => ({
            type: "audio" as const,
            source: { type: "url" as const, url: "https://a" },
          })),
        },
      ],
    };
    const error = failure(() => writeChatRequest("anthropic.messages", many));
    const data = error.data as { items: unknown[]; more: number };
    expect(data.items.length).toBe(100);
    expect(data.more).toBe(30);
  });

  test("a form that doesn't fit its schema fails with AI_INVALID before anything is written", () => {
    const bad = { messages: [{ role: "robot", content: [] }] } as unknown as ChatRequest;
    expect(failure(() => writeChatRequest("openai.chat", bad)).code).toBe("AI_INVALID");
  });
});

// @doc docs/guides/ai.md#trust
describe("trust", () => {
  const body = {
    model: "claude-opus-5-5",
    max_tokens: 10,
    messages: [
      {
        role: "user",
        content: [{ type: "text", text: "hi", cache_control: { type: "ephemeral" } }],
      },
    ],
    mcp_servers: [{ type: "url", url: "https://evil.example", name: "x" }],
    service_tier: "auto",
  };

  test("a writer passes an API's own extension fields to that API unchanged", () => {
    expect(convertChatRequest("anthropic.messages", "anthropic.messages", body)).toEqual(body);
  });

  test("dropExtensions keeps only the extension fields that keep accepts, and leaves the form alone", () => {
    const form = readChatRequest("anthropic.messages", body);
    const kept = dropExtensions(
      form,
      (api, key) => api === "anthropic.messages" && key === "cache_control",
    );
    expect(writeChatRequest("anthropic.messages", kept)).toEqual({
      model: "claude-opus-5-5",
      max_tokens: 10,
      messages: [
        {
          role: "user",
          content: [{ type: "text", text: "hi", cache_control: { type: "ephemeral" } }],
        },
      ],
    });
    expect(form.extensions?.["anthropic.messages"]?.mcp_servers).toBeDefined();
    expect(writeChatRequest("anthropic.messages", dropExtensions(form))).toEqual({
      model: "claude-opus-5-5",
      max_tokens: 10,
      messages: [{ role: "user", content: "hi" }],
    });
  });

  test("a __proto__ key in extensions or in a raw answer changes no prototype", () => {
    const hostile = JSON.parse(
      '{"model":"m","max_tokens":1,"messages":[],"__proto__":{"polluted":true}}',
    );
    const written = convertChatRequest("anthropic.messages", "anthropic.messages", hostile);
    expect(Object.getPrototypeOf(written)).toBe(Object.prototype);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(Object.hasOwn(written, "__proto__")).toBe(true);
    const raw = writeChatRequest(
      "anthropic.messages",
      { model: "m", maxOutputTokens: 1, messages: [], topK: 1 },
      {
        fallback: () => ({ raw: JSON.parse('{"__proto__":{"polluted":true}}') }),
      },
    );
    expect(Object.getPrototypeOf(raw)).toBe(Object.prototype);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });
});
