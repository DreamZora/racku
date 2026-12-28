/**
 * Fixtures of the chat APIs of racku/ai: requests, responses, streams, and errors of Anthropic's
 * Messages API and OpenAI's Chat Completions and Responses APIs, after their first-party
 * documentation, SDK types, and recorded streams, as the decision's Evidence names them.
 *
 * @decision .agents/decisions/261128_013446-ai-chat-formats.md#tests
 */

const sse = (event: string | undefined, data: unknown) =>
  `${event === undefined ? "" : `event: ${event}\n`}data: ${typeof data === "string" ? data : JSON.stringify(data)}\n\n`;

// --- Anthropic Messages -----------------------------------------------------------------------

/** A request that uses every row of the mapping table of Anthropic's requests. */
export const anthropicRequest = {
  model: "claude-opus-5-5",
  max_tokens: 4096,
  system: [
    { type: "text", text: "You are a careful assistant." },
    { type: "text", text: "Answer briefly.", cache_control: { type: "ephemeral", ttl: "1h" } },
  ],
  messages: [
    {
      role: "user",
      content: [
        { type: "text", text: "What's in this image, and the weather in Paris?" },
        {
          type: "image",
          source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgo=" },
        },
        { type: "image", source: { type: "url", url: "https://example.com/cat.jpg" } },
        {
          type: "document",
          source: { type: "base64", media_type: "application/pdf", data: "JVBERi0xLjQ=" },
          title: "Report",
        },
        {
          type: "document",
          source: { type: "text", media_type: "text/plain", data: "plain notes" },
          context: "notes",
          citations: { enabled: true },
        },
        { type: "document", source: { type: "file", file_id: "file_011" } },
        {
          type: "search_result",
          source: "https://example.com",
          title: "Result",
          content: [{ type: "text", text: "snippet" }],
        },
      ],
    },
    {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "", signature: "EqQBCkYIBRgCKkBsig" },
        { type: "redacted_thinking", data: "EmwKAhgBEgy3va3pzix" },
        {
          type: "text",
          text: "Paris is sunny today.",
          citations: [
            {
              type: "web_search_result_location",
              url: "https://weather.example/paris",
              title: "Paris weather",
              cited_text: "Sunny, 18°C",
              encrypted_index: "Eo8BCioIAhgB",
            },
          ],
        },
        {
          type: "server_tool_use",
          id: "srvtoolu_1",
          name: "web_search",
          input: { query: "Paris weather" },
        },
        {
          type: "tool_use",
          id: "toolu_01",
          name: "get_weather",
          input: { city: "Paris", unit: "celsius" },
        },
      ],
    },
    {
      role: "user",
      content: [
        {
          type: "tool_result",
          tool_use_id: "toolu_01",
          content: "18°C and sunny",
          is_error: false,
        },
        { type: "text", text: "Thanks. And tomorrow?" },
      ],
    },
    { role: "system", content: "Keep answers under 40 words." },
  ],
  tools: [
    {
      name: "get_weather",
      description: "The weather of a city",
      input_schema: {
        type: "object",
        properties: { city: { type: "string" }, unit: { type: "string" } },
        required: ["city"],
      },
      strict: true,
      cache_control: { type: "ephemeral" },
    },
    { type: "web_search_20260209", name: "web_search", max_uses: 3 },
  ],
  tool_choice: { type: "any", disable_parallel_tool_use: true },
  stop_sequences: ["\n\nHuman:"],
  temperature: 0.2,
  top_p: 0.9,
  top_k: 40,
  thinking: { type: "enabled", budget_tokens: 2048, display: "summarized" },
  output_config: { effort: "high", task_budget: { type: "tokens", total: 64000 } },
  metadata: { user_id: "user-42" },
  service_tier: "auto",
  stream: false,
};

/** A response with text, a tool call, thinking, and cache counts. */
export const anthropicResponse = {
  id: "msg_01XFDUDYJgAACzvnptvVoYEL",
  type: "message",
  role: "assistant",
  model: "claude-opus-5-5",
  content: [
    { type: "thinking", thinking: "The user wants the weather.", signature: "EqQBCkYIBRgC" },
    { type: "text", text: "I'll look that up." },
    {
      type: "tool_use",
      id: "toolu_01A09q90qw90lq917835lq9",
      name: "get_weather",
      input: { city: "Paris" },
    },
  ],
  stop_reason: "tool_use",
  stop_sequence: null,
  usage: {
    input_tokens: 2095,
    cache_creation_input_tokens: 100,
    cache_read_input_tokens: 400,
    cache_creation: { ephemeral_5m_input_tokens: 100, ephemeral_1h_input_tokens: 0 },
    output_tokens: 503,
    service_tier: "standard",
  },
};

/** A stream of text, thinking, a tool call, a server tool use with deltas, and a ping. */
export const anthropicStream = [
  sse("message_start", {
    type: "message_start",
    message: {
      id: "msg_1nZdL29xx5MUA1yADyHTEsnR8uuvGzszyY",
      type: "message",
      role: "assistant",
      content: [],
      model: "claude-opus-5-5",
      stop_reason: null,
      stop_sequence: null,
      usage: {
        input_tokens: 472,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
        output_tokens: 2,
      },
    },
  }),
  sse("content_block_start", {
    type: "content_block_start",
    index: 0,
    content_block: { type: "thinking", thinking: "", signature: "" },
  }),
  sse("content_block_delta", {
    type: "content_block_delta",
    index: 0,
    delta: { type: "thinking_delta", thinking: "Let me think." },
  }),
  sse("content_block_delta", {
    type: "content_block_delta",
    index: 0,
    delta: { type: "signature_delta", signature: "EqQBCgIYAhIM1g" },
  }),
  sse("content_block_stop", { type: "content_block_stop", index: 0 }),
  sse("ping", { type: "ping" }),
  sse("content_block_start", {
    type: "content_block_start",
    index: 1,
    content_block: { type: "text", text: "" },
  }),
  sse("content_block_delta", {
    type: "content_block_delta",
    index: 1,
    delta: { type: "text_delta", text: "Okay, let's check " },
  }),
  sse("content_block_delta", {
    type: "content_block_delta",
    index: 1,
    delta: { type: "text_delta", text: "the weather." },
  }),
  sse("content_block_stop", { type: "content_block_stop", index: 1 }),
  sse("content_block_start", {
    type: "content_block_start",
    index: 2,
    content_block: { type: "server_tool_use", id: "srvtoolu_01", name: "web_search", input: {} },
  }),
  sse("content_block_delta", {
    type: "content_block_delta",
    index: 2,
    delta: { type: "input_json_delta", partial_json: '{"query": "Paris"}' },
  }),
  sse("content_block_stop", { type: "content_block_stop", index: 2 }),
  sse("content_block_start", {
    type: "content_block_start",
    index: 3,
    content_block: {
      type: "tool_use",
      id: "toolu_01T1x1fJ34qAmk2tNTrN7Up6",
      name: "get_weather",
      input: {},
    },
  }),
  sse("content_block_delta", {
    type: "content_block_delta",
    index: 3,
    delta: { type: "input_json_delta", partial_json: "" },
  }),
  sse("content_block_delta", {
    type: "content_block_delta",
    index: 3,
    delta: { type: "input_json_delta", partial_json: '{"location": "San Fra' },
  }),
  sse("content_block_delta", {
    type: "content_block_delta",
    index: 3,
    delta: { type: "input_json_delta", partial_json: 'ncisco, CA"}' },
  }),
  sse("content_block_stop", { type: "content_block_stop", index: 3 }),
  sse("message_delta", {
    type: "message_delta",
    delta: { stop_reason: "tool_use", stop_sequence: null },
    usage: { output_tokens: 89 },
  }),
  sse("message_stop", { type: "message_stop" }),
].join("");

/** An error body of Anthropic's API, with its status. */
export const anthropicError = {
  status: 529,
  body: {
    type: "error",
    error: { type: "overloaded_error", message: "Overloaded" },
    request_id: "req_011CSHoEeqs5C35K2UUqR7Fy",
  },
};

// --- OpenAI Chat Completions ------------------------------------------------------------------

/** A request that uses every row of the mapping table of Chat Completions' requests. */
export const chatRequest = {
  model: "gpt-6.2-sol",
  messages: [
    { role: "developer", content: "Be concise." },
    { role: "system", content: [{ type: "text", text: "Use metric units." }], name: "rules" },
    {
      role: "user",
      content: [
        { type: "text", text: "Describe these, please." },
        { type: "image_url", image_url: { url: "https://example.com/cat.png", detail: "high" } },
        { type: "image_url", image_url: { url: "data:image/jpeg;base64,/9j/4AAQ" } },
        { type: "input_audio", input_audio: { data: "UklGRiQ=", format: "wav" } },
        {
          type: "file",
          file: { file_data: "data:application/pdf;base64,JVBERi0=", filename: "a.pdf" },
        },
        { type: "file", file: { file_id: "file-abc123" } },
      ],
    },
    {
      role: "assistant",
      content: null,
      tool_calls: [
        { id: "call_1", type: "function", function: { name: "lookup", arguments: '{"q":"cat"}' } },
        { id: "call_2", type: "custom", custom: { name: "sql", input: "SELECT 1" } },
      ],
    },
    { role: "tool", tool_call_id: "call_1", content: "a cat" },
    {
      role: "tool",
      tool_call_id: "call_2",
      content: [
        { type: "text", text: "1" },
        { type: "text", text: "row" },
      ],
    },
    { role: "assistant", content: "Both done.", refusal: null },
    { role: "assistant", content: [{ type: "refusal", refusal: "I can't help with that." }] },
    { role: "user", content: "Thanks.", name: "ada" },
  ],
  tools: [
    {
      type: "function",
      function: {
        name: "lookup",
        description: "Look a word up",
        parameters: { type: "object", properties: { q: { type: "string" } } },
        strict: true,
      },
    },
    {
      type: "custom",
      custom: {
        name: "sql",
        description: "Run SQL",
        format: { type: "grammar", grammar: { syntax: "lark", definition: "start: /.+/" } },
      },
    },
  ],
  tool_choice: { type: "function", function: { name: "lookup" } },
  parallel_tool_calls: true,
  max_completion_tokens: 500,
  temperature: 0.7,
  top_p: 1,
  stop: ["END"],
  reasoning_effort: "max",
  verbosity: "low",
  response_format: {
    type: "json_schema",
    json_schema: {
      name: "answer",
      description: "The answer",
      schema: { type: "object" },
      strict: true,
    },
  },
  safety_identifier: "user-9",
  seed: 7,
  n: 1,
  logprobs: false,
  store: true,
  metadata: { app: "notes" },
  service_tier: "auto",
  prompt_cache_key: "notes-v1",
  stream: true,
  stream_options: { include_usage: true },
};

/** A response with text and citations, a refusal, a tool call, and usage details. */
export const chatResponse = {
  id: "chatcmpl-B9MHDbslfkBeAs8l4bebGdFOJ6PeG",
  object: "chat.completion",
  created: 1741570283,
  model: "gpt-6.2-sol",
  choices: [
    {
      index: 0,
      message: {
        role: "assistant",
        content: "Paris is sunny, per the forecast.",
        refusal: null,
        annotations: [
          {
            type: "url_citation",
            url_citation: {
              start_index: 0,
              end_index: 15,
              url: "https://weather.example/paris",
              title: "Paris weather",
            },
          },
        ],
        tool_calls: [
          {
            id: "call_9",
            type: "function",
            function: { name: "save", arguments: '{"city":"Paris"}' },
          },
        ],
      },
      logprobs: null,
      finish_reason: "tool_calls",
    },
  ],
  usage: {
    prompt_tokens: 1117,
    completion_tokens: 46,
    total_tokens: 1163,
    prompt_tokens_details: { cached_tokens: 1024, cache_write_tokens: 0, audio_tokens: 0 },
    completion_tokens_details: {
      reasoning_tokens: 12,
      audio_tokens: 0,
      accepted_prediction_tokens: 0,
      rejected_prediction_tokens: 0,
    },
  },
  service_tier: "default",
  system_fingerprint: "fp_fc9f1d7035",
};

const chunk = (choices: unknown[], extra: Record<string, unknown> = {}) => ({
  id: "chatcmpl-ABfwAwrNePHUgBBezonVC6MX3zd63",
  object: "chat.completion.chunk",
  created: 1727346178,
  model: "gpt-4o-2024-08-06",
  system_fingerprint: "fp_5050236cbd",
  choices,
  ...extra,
});
const callDelta = (index: number, delta: Record<string, unknown>) => ({
  index: 0,
  delta: { tool_calls: [{ index, ...delta }] },
  logprobs: null,
  finish_reason: null,
});

/**
 * The stream of two parallel tool calls that openai-python records in its test snapshots, of
 * 2024-09-26, with the fragments of the arguments that the research left out written in full.
 */
export const chatStream = [
  sse(
    undefined,
    chunk([
      {
        index: 0,
        delta: { role: "assistant", content: null },
        logprobs: null,
        finish_reason: null,
      },
    ]),
  ),
  sse(
    undefined,
    chunk([
      callDelta(0, {
        id: "call_JMW1whyEaYG438VE1OIflxA2",
        type: "function",
        function: { name: "GetWeatherArgs", arguments: "" },
      }),
    ]),
  ),
  sse(undefined, chunk([callDelta(0, { function: { arguments: '{"ci' } })])),
  sse(undefined, chunk([callDelta(0, { function: { arguments: 'ty": "Edinburgh"' } })])),
  sse(undefined, chunk([callDelta(0, { function: { arguments: ', "country": "UK"}' } })])),
  sse(
    undefined,
    chunk([
      callDelta(1, {
        id: "call_DNYTawLBoN8fj3KN6qU9N1Ou",
        type: "function",
        function: { name: "get_stock_price", arguments: "" },
      }),
    ]),
  ),
  sse(undefined, chunk([callDelta(1, { function: { arguments: '{"ticker": "AAPL"' } })])),
  sse(undefined, chunk([callDelta(1, { function: { arguments: ', "exchange": "NASDAQ"}' } })])),
  sse(undefined, chunk([{ index: 0, delta: {}, logprobs: null, finish_reason: "tool_calls" }])),
  sse(
    undefined,
    chunk([], {
      usage: {
        prompt_tokens: 149,
        completion_tokens: 60,
        total_tokens: 209,
        completion_tokens_details: { reasoning_tokens: 0 },
      },
    }),
  ),
  sse(undefined, "[DONE]"),
].join("");

/** A stream of text and a refusal, in the shape of 2026, with the closing chunk of usage. */
export const chatTextStream = [
  sse(undefined, {
    id: "chatcmpl-1",
    object: "chat.completion.chunk",
    created: 1795000000,
    model: "gpt-6.2-sol",
    service_tier: "default",
    choices: [
      {
        index: 0,
        delta: { role: "assistant", content: "", refusal: null },
        logprobs: null,
        finish_reason: null,
      },
    ],
    obfuscation: "a1",
  }),
  sse(undefined, {
    id: "chatcmpl-1",
    object: "chat.completion.chunk",
    created: 1795000000,
    model: "gpt-6.2-sol",
    service_tier: "default",
    choices: [{ index: 0, delta: { content: "Hello" }, logprobs: null, finish_reason: null }],
    obfuscation: "b22",
  }),
  sse(undefined, {
    id: "chatcmpl-1",
    object: "chat.completion.chunk",
    created: 1795000000,
    model: "gpt-6.2-sol",
    service_tier: "default",
    choices: [{ index: 0, delta: { content: " world" }, logprobs: null, finish_reason: null }],
    obfuscation: "c333",
  }),
  sse(undefined, {
    id: "chatcmpl-1",
    object: "chat.completion.chunk",
    created: 1795000000,
    model: "gpt-6.2-sol",
    service_tier: "default",
    choices: [{ index: 0, delta: {}, logprobs: null, finish_reason: "stop" }],
    obfuscation: "d4",
  }),
  sse(undefined, "[DONE]"),
].join("");

/** An error body of OpenAI's API, with its status. */
export const openaiError = {
  status: 429,
  body: {
    error: {
      message: "Rate limit reached",
      type: "rate_limit_error",
      param: null,
      code: "rate_limit_exceeded",
    },
  },
};

// --- OpenAI Responses -------------------------------------------------------------------------

/** A request that uses every row of the mapping table of Responses' requests. */
export const responsesRequest = {
  model: "gpt-6.2-astra",
  instructions: "You are a helpful assistant.",
  input: [
    { role: "developer", content: "Prefer metric units." },
    {
      type: "message",
      role: "user",
      content: [
        { type: "input_text", text: "Weather, and what's in these?" },
        { type: "input_image", image_url: "data:image/png;base64,iVBORw0KGgo=", detail: "auto" },
        { type: "input_image", file_id: "file-img", detail: "high" },
        { type: "input_file", file_url: "https://example.com/report.pdf" },
        {
          type: "input_file",
          file_data: "data:application/pdf;base64,JVBERi0=",
          filename: "notes.pdf",
        },
      ],
    },
    {
      type: "reasoning",
      id: "rs_1",
      summary: [{ type: "summary_text", text: "**Checking weather**" }],
      encrypted_content: "gAAAAABn",
    },
    {
      type: "message",
      id: "msg_1",
      role: "assistant",
      status: "completed",
      content: [
        {
          type: "output_text",
          text: "Checking the forecast.",
          annotations: [
            {
              type: "url_citation",
              url: "https://weather.example",
              title: "Weather",
              start_index: 0,
              end_index: 8,
            },
          ],
        },
      ],
    },
    {
      type: "function_call",
      id: "fc_1",
      call_id: "call_1",
      name: "get_weather",
      arguments: '{"city":"Paris"}',
      status: "completed",
    },
    { type: "custom_tool_call", id: "ctc_1", call_id: "call_2", name: "sql", input: "SELECT 1" },
    { type: "function_call_output", call_id: "call_1", output: "sunny" },
    {
      type: "custom_tool_call_output",
      call_id: "call_2",
      output: [{ type: "input_text", text: "1" }],
    },
    {
      type: "web_search_call",
      id: "ws_1",
      status: "completed",
      action: { type: "search", queries: ["paris weather"] },
    },
    { role: "assistant", content: "It's sunny.", phase: "final_answer" },
    { type: "item_reference", id: "msg_0" },
  ],
  tools: [
    {
      type: "function",
      name: "get_weather",
      description: "The weather of a city",
      parameters: { type: "object", properties: { city: { type: "string" } } },
      strict: false,
    },
    {
      type: "custom",
      name: "sql",
      format: { type: "grammar", syntax: "lark", definition: "start: /.+/" },
    },
    { type: "web_search", search_context_size: "low" },
  ],
  tool_choice: { type: "custom", name: "sql" },
  parallel_tool_calls: false,
  max_output_tokens: 2000,
  temperature: 1,
  top_p: 1,
  reasoning: { effort: "low", summary: "auto", mode: "standard" },
  text: {
    format: { type: "json_schema", name: "answer", schema: { type: "object" }, strict: true },
    verbosity: "low",
  },
  safety_identifier: "user-7",
  store: false,
  include: ["reasoning.encrypted_content"],
  prompt_cache_key: "weather",
  stream: true,
};

/** A response with reasoning, a message with a citation, a call, and a hosted tool's item. */
export const responsesResponse = {
  id: "resp_67ccd2bed1ec8190b14f964abc0542670bb6a6b452d3795b",
  object: "response",
  created_at: 1741476542,
  status: "completed",
  error: null,
  incomplete_details: null,
  instructions: null,
  max_output_tokens: null,
  model: "gpt-6.2-astra",
  output: [
    {
      type: "reasoning",
      id: "rs_2",
      summary: [{ type: "summary_text", text: "Thinking" }],
      encrypted_content: "gAAAAABo",
    },
    {
      type: "web_search_call",
      id: "ws_2",
      status: "completed",
      action: { type: "search", queries: ["otters"] },
    },
    {
      type: "message",
      id: "msg_67ccd2bf17f0819081ff3bb2cf6508e60bb6a6b452d3795b",
      status: "completed",
      role: "assistant",
      content: [
        {
          type: "output_text",
          text: "In a peaceful grove beneath a silver moon, a unicorn named Lumina discovered a hidden pool.",
          annotations: [
            {
              type: "url_citation",
              url: "https://example.com/lumina",
              title: "Lumina",
              start_index: 0,
              end_index: 20,
            },
          ],
          logprobs: [],
        },
      ],
    },
    {
      type: "function_call",
      id: "fc_2",
      call_id: "call_9",
      name: "save_story",
      arguments: '{"title":"Lumina"}',
      status: "completed",
    },
  ],
  parallel_tool_calls: true,
  previous_response_id: null,
  reasoning: { effort: "low", summary: "auto" },
  store: true,
  temperature: 1,
  text: { format: { type: "text" } },
  tool_choice: "auto",
  tools: [],
  top_p: 1,
  truncation: "disabled",
  usage: {
    input_tokens: 36,
    input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
    output_tokens: 87,
    output_tokens_details: { reasoning_tokens: 32 },
    total_tokens: 123,
  },
  user: null,
  metadata: {},
};

const created = {
  id: "resp_67c9fdcecf488190bdd9a0409de3a1ec07b8b0ad4e5eb654",
  object: "response",
  access_programs: null,
  created_at: 1741290958,
  status: "in_progress",
  error: null,
  incomplete_details: null,
  instructions: "You are a helpful assistant.",
  max_output_tokens: null,
  model: "gpt-6.2-astra",
  output: [],
  parallel_tool_calls: true,
  previous_response_id: null,
  reasoning: { effort: null, summary: null },
  store: true,
  temperature: 1.0,
  text: { format: { type: "text" } },
  tool_choice: "auto",
  tools: [],
  top_p: 1.0,
  truncation: "disabled",
  usage: null,
  user: null,
  metadata: {},
};
const message = "msg_67c9fdcf37fc8190ba82116e33fb28c507b8b0ad4e5eb654";
const text = "Hi there! How can I assist you today?";
const deltas = ["Hi", " there", "!", " How can I", " assist you", " today?"];
const doneItem = {
  id: message,
  type: "message",
  status: "completed",
  role: "assistant",
  content: [{ type: "output_text", text, annotations: [], logprobs: [] }],
};

/**
 * The streaming example of `POST /responses` in OpenAI's specification, with the deltas that it
 * leaves out written in full, so that its `.done` events repeat what came before.
 */
export const responsesStream = [
  sse("response.created", { type: "response.created", response: created, sequence_number: 0 }),
  sse("response.in_progress", {
    type: "response.in_progress",
    response: created,
    sequence_number: 1,
  }),
  sse("response.output_item.added", {
    type: "response.output_item.added",
    output_index: 0,
    item: { id: message, type: "message", status: "in_progress", role: "assistant", content: [] },
    sequence_number: 2,
  }),
  sse("response.content_part.added", {
    type: "response.content_part.added",
    item_id: message,
    output_index: 0,
    content_index: 0,
    part: { type: "output_text", text: "", annotations: [], logprobs: [] },
    sequence_number: 3,
  }),
  ...deltas.map((delta, i) =>
    sse("response.output_text.delta", {
      type: "response.output_text.delta",
      item_id: message,
      output_index: 0,
      content_index: 0,
      delta,
      sequence_number: 4 + i,
      logprobs: [],
    }),
  ),
  sse("response.output_text.done", {
    type: "response.output_text.done",
    item_id: message,
    output_index: 0,
    content_index: 0,
    text,
    sequence_number: 10,
    logprobs: [],
  }),
  sse("response.content_part.done", {
    type: "response.content_part.done",
    item_id: message,
    output_index: 0,
    content_index: 0,
    part: { type: "output_text", text, annotations: [], logprobs: [] },
    sequence_number: 11,
  }),
  sse("response.output_item.done", {
    type: "response.output_item.done",
    output_index: 0,
    item: doneItem,
    sequence_number: 12,
  }),
  sse("response.completed", {
    type: "response.completed",
    response: {
      ...created,
      status: "completed",
      output: [doneItem],
      usage: {
        input_tokens: 37,
        output_tokens: 11,
        output_tokens_details: { reasoning_tokens: 0 },
        total_tokens: 48,
        input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
      },
    },
    sequence_number: 13,
  }),
].join("");

/** A stream of a reasoning summary and a function call, built from the events' schemas. */
export const responsesCallStream = [
  sse("response.created", {
    type: "response.created",
    sequence_number: 0,
    response: { ...created, instructions: null },
  }),
  sse("response.in_progress", {
    type: "response.in_progress",
    sequence_number: 1,
    response: { ...created, instructions: null },
  }),
  sse("response.output_item.added", {
    type: "response.output_item.added",
    sequence_number: 2,
    output_index: 0,
    item: { type: "reasoning", id: "rs_1", summary: [] },
  }),
  sse("response.reasoning_summary_part.added", {
    type: "response.reasoning_summary_part.added",
    sequence_number: 3,
    item_id: "rs_1",
    output_index: 0,
    summary_index: 0,
    part: { type: "summary_text", text: "" },
  }),
  sse("response.reasoning_summary_text.delta", {
    type: "response.reasoning_summary_text.delta",
    sequence_number: 4,
    item_id: "rs_1",
    output_index: 0,
    summary_index: 0,
    delta: "**Checking weather**",
  }),
  sse("response.reasoning_summary_text.done", {
    type: "response.reasoning_summary_text.done",
    sequence_number: 5,
    item_id: "rs_1",
    output_index: 0,
    summary_index: 0,
    text: "**Checking weather**",
  }),
  sse("response.reasoning_summary_part.done", {
    type: "response.reasoning_summary_part.done",
    sequence_number: 6,
    item_id: "rs_1",
    output_index: 0,
    summary_index: 0,
    part: { type: "summary_text", text: "**Checking weather**" },
  }),
  sse("response.output_item.done", {
    type: "response.output_item.done",
    sequence_number: 7,
    output_index: 0,
    item: {
      type: "reasoning",
      id: "rs_1",
      summary: [{ type: "summary_text", text: "**Checking weather**" }],
      encrypted_content: "gAAAAABp",
    },
  }),
  sse("response.output_item.added", {
    type: "response.output_item.added",
    sequence_number: 8,
    output_index: 1,
    item: {
      type: "function_call",
      id: "fc_1",
      call_id: "call_1",
      name: "get_weather",
      arguments: "",
      status: "in_progress",
    },
  }),
  sse("response.function_call_arguments.delta", {
    type: "response.function_call_arguments.delta",
    sequence_number: 9,
    item_id: "fc_1",
    output_index: 1,
    delta: '{"city":"Paris"}',
  }),
  sse("response.function_call_arguments.done", {
    type: "response.function_call_arguments.done",
    sequence_number: 10,
    item_id: "fc_1",
    output_index: 1,
    arguments: '{"city":"Paris"}',
  }),
  sse("response.output_item.done", {
    type: "response.output_item.done",
    sequence_number: 11,
    output_index: 1,
    item: {
      type: "function_call",
      id: "fc_1",
      call_id: "call_1",
      name: "get_weather",
      arguments: '{"city":"Paris"}',
      status: "completed",
    },
  }),
  sse("response.completed", {
    type: "response.completed",
    sequence_number: 12,
    response: {
      ...created,
      instructions: null,
      status: "completed",
      output: [
        {
          type: "reasoning",
          id: "rs_1",
          summary: [{ type: "summary_text", text: "**Checking weather**" }],
          encrypted_content: "gAAAAABp",
        },
        {
          type: "function_call",
          id: "fc_1",
          call_id: "call_1",
          name: "get_weather",
          arguments: '{"city":"Paris"}',
          status: "completed",
        },
      ],
      usage: {
        input_tokens: 20,
        output_tokens: 30,
        output_tokens_details: { reasoning_tokens: 16 },
        total_tokens: 50,
        input_tokens_details: { cached_tokens: 0 },
      },
    },
  }),
].join("");

/** The `error` event of a stream of Responses, followed by `response.failed`. */
export const responsesFailedStream = [
  sse("response.created", { type: "response.created", sequence_number: 0, response: created }),
  sse("error", {
    type: "error",
    code: "server_error",
    message: "The server had an error",
    param: null,
    sequence_number: 1,
  }),
  sse("response.failed", {
    type: "response.failed",
    sequence_number: 2,
    response: {
      ...created,
      status: "failed",
      error: { code: "server_error", message: "The server had an error" },
    },
  }),
].join("");
