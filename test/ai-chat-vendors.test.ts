/**
 * Tests of the chat formats against what other vendors and gateways send that serve OpenAI's and
 * Anthropic's APIs: a model's reasoning in each place that Chat Completions have for it, whole and
 * streamed, and what goes back of it; lists of chunks as an answer's content; the fields and the
 * missing indexes of a stream's calls; empty signatures; errors, and finish reasons that stand for
 * one, inside answers; closing marks; and fields that set nothing. Agents, and the guide's code for a
 * gateway and for a conversation that goes on with another model, run against fake vendors that
 * refuse what the real ones refuse.
 *
 * The shapes are those of the vendors' documentation and of recorded answers, with other texts.
 *
 * @decision .agents/decisions/261227_204509-ai-chat-of-other-vendors.md
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  type AgentHooks,
  type AiError,
  type AiVendor,
  agent,
  type ChatApi,
  type ChatMessage,
  type ChatPart,
  type ChatRequest,
  type ChatResponse,
  type ChatStreamEvent,
  chatEvents,
  collectChat,
  convertChatResponse,
  convertChatStream,
  dropExtensions,
  readChatRequest,
  readChatResponse,
  readChatStream,
  readDecisionRequest,
  readError,
  SseReader,
  sendChat,
  streamChat,
  type Unmapped,
  writeChatRequest,
  writeChatResponse,
  writeChatStream,
  writeDecisionRequest,
} from "racku/ai";
import { RackError } from "../src/errors.ts";
import { perplexityRequest, typesafeScore } from "./fixtures/ai/decision.ts";
import { block as guideBlock, load } from "./fixtures/ai/guide.ts";

const API = "openai.chat";
const APIS: ChatApi[] = ["anthropic.messages", API, "openai.responses"];
type Json = Record<string, unknown>;

// --- What a vendor sends ----------------------------------------------------------------------

/** The data of a stream's events, as the text of the stream. */
const sse = (events: readonly unknown[], done = true): string =>
  [...events.map((event) => JSON.stringify(event)), ...(done ? ["[DONE]"] : [])]
    .map((data) => `data: ${data}\n\n`)
    .join("");

/** A chunk of a stream of Chat Completions with one choice. */
const chunk = (delta: Json, more: Json = {}, choice: Json = {}): Json => ({
  id: "gen-1",
  object: "chat.completion.chunk",
  created: 1,
  model: "m",
  ...more,
  choices: [{ index: 0, delta, finish_reason: null, logprobs: null, ...choice }],
});

const finish = (finish_reason: string, delta: Json = {}, more: Json = {}): Json =>
  chunk(delta, more, { finish_reason });

/** A whole answer of Chat Completions with one choice. */
const whole = (message: Json, choice: Json = {}, more: Json = {}): Json => ({
  id: "gen-1",
  object: "chat.completion",
  created: 1,
  model: "m",
  choices: [
    {
      index: 0,
      message: { role: "assistant", refusal: null, ...message },
      logprobs: null,
      finish_reason: "stop",
      ...choice,
    },
  ],
  usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
  ...more,
});

// --- Reading and writing ----------------------------------------------------------------------

function read(api: ChatApi, text: string): ChatStreamEvent[] {
  const parser = new SseReader();
  const reader = readChatStream(api);
  const events = [...parser.push(text), ...parser.end()].flatMap((event) => reader.push(event));
  return [...events, ...reader.end()];
}

function collect(events: readonly ChatStreamEvent[]): ChatResponse {
  const collector = collectChat();
  for (const event of events) collector.push(event);
  return collector.result();
}

/** The data of the events with which a writer writes events of the form. */
function write(api: ChatApi, events: readonly ChatStreamEvent[], options = {}): Json[] {
  const writer = writeChatStream(api, options);
  return events
    .flatMap((event) => writer.push(event))
    .flatMap(({ data }) => (data === "[DONE]" ? [] : [JSON.parse(data) as Json]));
}

const deltaOf = (event: Json): Json =>
  ((event.choices as Json[] | undefined)?.[0]?.delta as Json | undefined) ?? {};

/** The assistant message with which a request gives an answer back, as an agent does. */
function sentBack(content: readonly ChatPart[], options = {}): Json {
  const request: ChatRequest = {
    model: "m",
    messages: [{ role: "assistant", content: [...content] }],
  };
  return (writeChatRequest(API, request, options).messages as Json[])[0] as Json;
}

const contentOf = (response: ChatResponse): ChatPart[] => response.choices[0]?.content ?? [];
const typesOf = (events: readonly ChatStreamEvent[]): string =>
  events.map((event) => event.type).join(" ");

function failureOf(run: () => unknown): RackError {
  try {
    run();
  } catch (error) {
    if (error instanceof RackError) return error;
    throw error;
  }
  throw new Error("it didn't fail");
}

const THOUGHT = "I need the weather first.";
const SAID = "It's 4 degrees in Oslo.";

// @decision .agents/decisions/261227_204509-ai-chat-of-other-vendors.md#reasoning-in-chat-completions
// @doc docs/reference/ai.md#a-models-reasoning-in-chat-completions
describe("a model's reasoning in Chat Completions", () => {
  const details = [{ type: "reasoning.text", text: THOUGHT, format: "unknown", index: 0 }];
  /** An assistant message with reasoning in each place, its part, and what goes back of it. */
  const places: { vendor: string; message: Json; part: Json; back?: Json }[] = [
    {
      vendor: "DeepSeek",
      message: { content: SAID, reasoning_content: THOUGHT },
      part: { text: THOUGHT },
    },
    {
      vendor: "Groq",
      message: { content: SAID, reasoning: THOUGHT },
      part: { field: "reasoning", text: THOUGHT },
    },
    {
      vendor: "OpenRouter",
      message: { content: SAID, reasoning: THOUGHT, reasoning_details: details },
      part: {
        field: "reasoning_details",
        text: THOUGHT,
        extensions: { [API]: { reasoning_details: details } },
      },
      // The list alone: the text beside it only repeats it.
      back: { content: SAID, reasoning_details: details },
    },
    {
      vendor: "Mistral",
      message: {
        content: [
          { type: "thinking", thinking: [{ type: "text", text: THOUGHT }], signature: "S" },
          { type: "text", text: SAID },
        ],
      },
      part: { field: "content", text: THOUGHT, signature: "S" },
    },
  ];

  for (const { vendor, message, part, back = message } of places) {
    test(`${vendor}'s is a part, which an answer gives back as it came, and a request where the vendor wants it`, () => {
      const response = readChatResponse(API, whole(message));
      expect(contentOf(response)).toEqual([
        { type: "reasoning", api: API, ...part } as ChatPart,
        { type: "text", text: SAID },
      ]);
      expect(writeChatResponse(API, response)).toEqual(whole(message));
      expect(sentBack(contentOf(response))).toEqual({ role: "assistant", ...back });
      // A client's request holds it as the vendor's answer did.
      const request = readChatRequest(API, {
        model: "m",
        messages: [{ role: "assistant", ...message }],
      });
      expect(request.messages[0]).toEqual({ role: "assistant", content: contentOf(response) });
    });

    test(`${vendor}'s stays out of the other two APIs, and the rest goes on`, () => {
      for (const to of ["anthropic.messages", "openai.responses"] as const) {
        const body = convertChatResponse(API, to, whole(message));
        expect(JSON.stringify(body)).toContain(SAID);
        expect(JSON.stringify(body)).not.toContain(THOUGHT);
      }
    });
  }

  /** The streams of the same four answers, in their vendors' chunks. */
  const [half, rest] = [THOUGHT.slice(0, 9), THOUGHT.slice(9)];
  const piece = (text: string) => [{ type: "reasoning.text", text, format: "unknown", index: 0 }];
  const thinking = (text: string, more = {}) => ({
    type: "thinking",
    thinking: [{ type: "text", text }],
    ...more,
  });
  const streams: Record<string, Json[]> = {
    DeepSeek: [
      chunk({ role: "assistant", content: null, reasoning_content: "" }),
      chunk({ content: null, reasoning_content: half }),
      chunk({ content: null, reasoning_content: rest }),
      chunk({ content: SAID, reasoning_content: null }),
      finish("stop", { content: "", reasoning_content: null }),
    ],
    Groq: [
      chunk({ role: "assistant", content: "" }),
      chunk({ reasoning: half }),
      chunk({ reasoning: rest }),
      chunk({ content: SAID }),
      finish("stop"),
    ],
    // Each chunk has both fields, and the closing one comes twice.
    OpenRouter: [
      chunk({ role: "assistant", content: "", reasoning: half, reasoning_details: piece(half) }),
      chunk({ role: "assistant", content: "", reasoning: rest, reasoning_details: piece(rest) }),
      chunk({ role: "assistant", content: SAID }),
      finish("stop", { role: "assistant", content: "", reasoning: null }),
      finish(
        "stop",
        { role: "assistant", content: "" },
        { usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } },
      ),
    ],
    // A list while the model thinks, one with the closing chunk and the first text, then a string.
    Mistral: [
      chunk({ role: "assistant", content: "" }),
      chunk({ content: [thinking(half)] }),
      chunk({
        content: [thinking(rest, { signature: "S" }), { type: "text", text: SAID.slice(0, 4) }],
      }),
      chunk({ content: SAID.slice(4) }),
      finish("stop"),
    ],
  };

  for (const { vendor, part } of places) {
    test(`${vendor}'s stream collects into the same parts, and goes on as it came`, () => {
      const events = read(API, sse(streams[vendor] as Json[]));
      const response = collect(events);
      const expected = [
        { type: "reasoning", api: API, ...part } as ChatPart,
        { type: "text", text: SAID },
      ] as ChatPart[];
      expect(contentOf(response)).toEqual(expected);
      expect(response.choices[0]?.stopReason).toBe("end");
      // Written back, as a gateway does, and read again: nothing is lost, and nothing comes twice.
      for (const given of [events, chatEvents(response)]) {
        const written = write(API, given);
        expect(contentOf(collect(read(API, sse(written))))).toEqual(expected);
        const text = (key: string) =>
          written.map((event) => deltaOf(event)[key]).filter((value) => typeof value === "string");
        for (const key of ["reasoning_content", "reasoning"]) {
          const has = (streams[vendor] as Json[]).some((event) => deltaOf(event)[key]);
          expect({ key, text: text(key).join("") }).toEqual({ key, text: has ? THOUGHT : "" });
        }
      }
      // What the choice keeps has none of it, so that nothing overwrites the parts.
      expect(JSON.stringify(response.choices[0]?.extensions ?? {})).not.toContain("reasoning");
      const answer = writeChatResponse(API, response) as { choices: { message: Json }[] };
      expect(contentOf(readChatResponse(API, answer))).toEqual(expected);
      for (const to of ["anthropic.messages", "openai.responses"] as const) {
        const converted = JSON.stringify(write(to, events));
        expect(converted).toContain(SAID.slice(4));
        expect(converted).not.toContain(rest);
      }
    });
  }

  test("empty reasoning goes back empty, whole and streamed, and written as it began", () => {
    for (const [message, back] of [
      [{ reasoning_content: "" }, { reasoning_content: "" }],
      [{ reasoning: "" }, { reasoning: "" }],
      [{ reasoning_details: [] }, { reasoning_details: [] }],
      [{ reasoning: "", reasoning_details: [] }, { reasoning_details: [] }],
    ] as [Json, Json][]) {
      const said = { content: SAID, ...message };
      const events = read(API, sse([chunk({ role: "assistant", ...said }), finish("stop")]));
      const expected = { role: "assistant", content: SAID, ...back };
      for (const given of [events, chatEvents(readChatResponse(API, whole(said)))]) {
        expect(sentBack(contentOf(collect(given)))).toEqual(expected);
        // Through a gateway that streams it on, too.
        const again = collect(read(API, sse(write(API, given))));
        expect(sentBack(contentOf(again))).toEqual(expected);
      }
    }
    // A null is no reasoning, and stays where unknown fields stay.
    for (const field of ["reasoning_content", "reasoning", "reasoning_details"]) {
      const none = whole({ content: SAID, [field]: null });
      const response = readChatResponse(API, none);
      expect(contentOf(response)).toEqual([{ type: "text", text: SAID }]);
      expect(writeChatResponse(API, response)).toEqual(none);
    }
  });

  test("of two texts the first that isn't empty is the reasoning, and the other stays the message's own field", () => {
    const cases: [Json, Json, Json][] = [
      [{ reasoning_content: "" }, { reasoning: THOUGHT }, { field: "reasoning", text: THOUGHT }],
      [{ reasoning: "Hm." }, { reasoning_content: THOUGHT }, { text: THOUGHT }],
      [{ reasoning: "" }, { reasoning_content: "" }, { text: "" }],
    ];
    for (const [other, read, part] of cases) {
      const both = whole({ content: SAID, ...other, ...read });
      const response = readChatResponse(API, both);
      expect(contentOf(response)[0]).toEqual({ type: "reasoning", api: API, ...part } as ChatPart);
      expect(response.choices[0]?.extensions?.[API]).toEqual({ message: other });
      expect(writeChatResponse(API, response)).toEqual(both);
    }
  });

  test("a part that names no field goes into reasoning_content, and several of a field into one text, or one list", () => {
    /** The message that holds the same parts in a request, and in an answer. */
    const both = (content: ChatPart[]): Json[] => {
      const answer = writeChatResponse(API, { model: "m", choices: [{ content }] });
      const [{ message }] = answer.choices as [{ message: Json }];
      const { refusal: _, ...said } = message;
      return [sentBack(content), said];
    };
    for (const [field, key] of [
      [{}, "reasoning_content"],
      [{ field: "reasoning" }, "reasoning"],
    ] as const) {
      const part = (text: string): ChatPart => ({ type: "reasoning", api: API, ...field, text });
      for (const message of both([part("a"), { type: "text", text: "t" }, part("b")]))
        expect(message).toEqual({ role: "assistant", [key]: "ab", content: "t" });
    }
    const listed = (data: string): ChatPart => ({
      type: "reasoning",
      api: API,
      field: "reasoning_details",
      extensions: { [API]: { reasoning_details: [{ type: "reasoning.encrypted", data }] } },
    });
    for (const message of both([listed("a"), listed("b")]))
      expect(message.reasoning_details).toEqual([
        { type: "reasoning.encrypted", data: "a" },
        { type: "reasoning.encrypted", data: "b" },
      ]);
    // Two chunks of a list stay two, since each can have its own signature.
    const signed = (text: string, signature: string): ChatPart => ({
      type: "reasoning",
      api: API,
      field: "content",
      text,
      signature,
    });
    for (const message of both([signed("a", "A"), signed("b", "B")]))
      expect(message.content).toEqual([
        { type: "thinking", thinking: [{ type: "text", text: "a" }], signature: "A" },
        { type: "thinking", thinking: [{ type: "text", text: "b" }], signature: "B" },
      ]);
  });

  // @doc docs/reference/ai.md#normalizations
  test("a text that came as reasoning_content beside a list is written as reasoning, and the texts of a thinking chunk as one", () => {
    const written = (message: Json) =>
      writeChatResponse(API, readChatResponse(API, whole(message)));
    const beside = { content: SAID, reasoning_details: details };
    expect(written({ ...beside, reasoning_content: THOUGHT })).toEqual(
      whole({ ...beside, reasoning: THOUGHT }),
    );
    const thinking = (...texts: string[]) => ({
      content: [{ type: "thinking", thinking: texts.map((text) => ({ type: "text", text })) }],
    });
    expect(written(thinking("a", "b"))).toEqual(whole(thinking("ab")));
  });

  test("another API's reasoning stays out of Chat Completions, and what has no place there is the fallback's", () => {
    const seen: Unmapped[] = [];
    const fallback = (item: Unmapped) => {
      seen.push(item);
      return undefined;
    };
    const parts: ChatPart[] = [
      { type: "reasoning", api: "anthropic.messages", text: "x", signature: "S" },
      { type: "reasoning", api: API, text: "y", summary: ["z"], signature: "S", encrypted: "e" },
    ];
    expect(sentBack(parts, { fallback })).toEqual({
      role: "assistant",
      reasoning_content: "y",
      content: null,
    });
    expect(seen.map((item) => [item.kind, item.path, item.otherwise])).toEqual([
      ["item", "messages[0].content[0]", "drop"],
      ["field", "messages[0].content[1].summary", "drop"],
      ["field", "messages[0].content[1].signature", "drop"],
      ["field", "messages[0].content[1].encrypted", "drop"],
    ]);
  });

  test("a fallback can put a part of Chat Completions in the place of another, and it goes where its field says", () => {
    const text = (text: string) => ({ type: "text", text });
    const reasoning = { type: "reasoning", api: API } as const;
    const thinking = { type: "thinking", thinking: [text("y")] };
    const unknown = { type: "reference", reference_ids: [3] };
    const call = { id: "a", type: "later", later: {} };
    const extensions = { [API]: { reasoning_details: details } };
    /** Each part with its message, and with the delta that begins it in a stream. */
    const cases: [ChatPart, Json, Json][] = [
      [
        { ...reasoning, text: "" },
        { reasoning_content: "", content: SAID },
        { reasoning_content: "" },
      ],
      [
        { ...reasoning, field: "reasoning_details", extensions },
        { reasoning_details: details, content: SAID },
        { reasoning_details: details },
      ],
      [
        { ...reasoning, field: "content", text: "y" },
        { content: [thinking, text(SAID)] },
        { content: [thinking] },
      ],
      [
        { type: "vendor", api: API, value: unknown },
        { content: [unknown, text(SAID)] },
        { content: [unknown] },
      ],
      [
        { type: "vendor", api: API, value: call },
        { content: SAID, tool_calls: [call] },
        { tool_calls: [{ index: 0, ...call }] },
      ],
    ];
    const content: ChatPart[] = [
      { type: "reasoning", api: "anthropic.messages", text: THOUGHT, signature: "S" },
      { type: "text", text: SAID },
    ];
    const response: ChatResponse = { model: "m", choices: [{ content }] };
    for (const [replace, message, delta] of cases) {
      const options = { fallback: () => ({ replace }) };
      expect(sentBack(content, options)).toEqual({ role: "assistant", ...message });
      expect(writeChatResponse(API, response, options)).toMatchObject({
        choices: [{ message: { role: "assistant", refusal: null, ...message } }],
      });
      const [, begins, says] = write(API, chatEvents(response), options).map(deltaOf);
      expect([begins, says]).toEqual([delta, { content: SAID }]);
    }
  });
});

/** How OpenRouter's SDK joins the pieces of a list, by the source that the decision names. */
function joinedBySdk(pieces: readonly Json[]): Json[] {
  const items: Json[] = [];
  for (const piece of pieces) {
    const last = items.at(-1);
    const key = { "reasoning.text": "text", "reasoning.summary": "summary" }[piece.type as string];
    if (key === undefined || last?.type !== piece.type || (key === "text" && last?.signature)) {
      items.push({ ...piece });
      continue;
    }
    const joined = last as Json;
    joined[key] = `${joined[key] || ""}${piece[key] || ""}`;
    for (const field of key === "text" ? ["signature", "format"] : ["format"])
      joined[field] ||= piece[field];
  }
  return items;
}

/** The reasoning that a client shows which reads chunks as that SDK does: a text, or its pieces. */
function shown(chunks: readonly Json[]): string {
  return chunks
    .map((given) => {
      const { reasoning, reasoning_details: pieces } = deltaOf(given);
      if (!Array.isArray(pieces) || pieces.length === 0) return reasoning ?? "";
      return pieces.map((piece: Json) => piece.text ?? piece.summary ?? "").join("");
    })
    .join("");
}

// @decision .agents/decisions/261227_204509-ai-chat-of-other-vendors.md#reasoning-in-chat-completions
// @doc docs/reference/ai.md#a-models-reasoning-in-chat-completions
describe("reasoning_details", () => {
  const TEXT = "reasoning.text";
  const detailsOf = (response: ChatResponse) => {
    const [part] = contentOf(response);
    return part?.type === "reasoning" ? part.extensions?.[API]?.reasoning_details : undefined;
  };
  /** The list that a stream's pieces give, one chunk for each list of them. */
  const joined = (...lists: Json[][]) =>
    detailsOf(
      collect(
        read(
          API,
          sse([...lists.map((list) => chunk({ reasoning_details: list })), finish("stop")]),
        ),
      ),
    );

  test("the pieces of a text join until its signature, and it takes what it lacks, for which an empty value counts too", () => {
    const format = "anthropic-claude-v1";
    expect(
      joined(
        [{ type: TEXT, text: "Let ", signature: "", id: null, index: 0 }],
        [{ type: TEXT, text: "me", signature: null, id: "r1", format, index: 1 }],
        [{ type: TEXT, signature: "A", id: "r2", format: "", index: 0 }],
        [{ type: TEXT, text: "Next", format, index: 0 }],
        [{ type: TEXT, text: "", signature: "B", format, index: 0 }],
      ),
    ).toEqual([
      { type: TEXT, text: "Let me", signature: "A", id: "r1", format, index: 0 },
      { type: TEXT, text: "Next", signature: "B", format, index: 0 },
    ]);
  });

  test("the pieces of a summary join, and every other item stays as it came", () => {
    const summary = (text: string) => ({ type: "reasoning.summary", summary: text, index: 0 });
    const secret = (data: string) => ({ type: "reasoning.encrypted", data, index: 0 });
    const call = { type: "reasoning.server_tool_call", id: "c", index: 1 };
    expect(
      joined(
        [summary("a"), summary("b")],
        [secret("x"), secret("y")],
        [summary("c")],
        [call],
        [{ type: TEXT, text: "t", index: 0 }],
      ),
    ).toEqual([
      summary("ab"),
      secret("x"),
      secret("y"),
      summary("c"),
      call,
      { type: TEXT, text: "t", index: 0 },
    ]);
  });

  test("in any sequence, the pieces of a list join as OpenRouter's SDK joins them", () => {
    // From a seed, so that a failure comes again.
    let state = 261227;
    const pick = <T>(...values: T[]): T => {
      state = (state * 48271) % (2 ** 31 - 1);
      return values[state % values.length] as T;
    };
    const piece = (): Json => {
      const kind = pick("text", "text", "summary", "encrypted");
      return {
        type: `reasoning.${kind}`,
        [kind === "encrypted" ? "data" : kind]: pick("a", "b", "", null, undefined),
        ...(kind === "text" ? { signature: pick("S", "T", "", null, undefined, undefined) } : {}),
        format: pick("f", "g", "", null, undefined),
      };
    };
    /** The items without the fields that hold nothing, which the two leave in different ways. */
    const held = (items: unknown) =>
      (items as Json[]).map((item) =>
        Object.fromEntries(Object.entries(item).filter(([, value]) => value)),
      );
    for (let i = 0; i < 4000; i++) {
      const lists = Array.from({ length: pick(1, 2, 3, 5, 8) }, () =>
        Array.from({ length: pick(1, 1, 2, 3) }, piece),
      );
      expect({ lists, items: held(joined(...lists)) }).toEqual({
        lists,
        items: held(joinedBySdk(lists.flat())),
      });
    }
  });

  test("a client that takes a chunk's text from its pieces, as that SDK does, shows it once, behind a gateway and from chatEvents()", () => {
    for (const key of ["text", "summary"]) {
      const piece = (text: string, more: Json = {}) => ({
        type: `reasoning.${key}`,
        [key]: text,
        format: "unknown",
        ...more,
      });
      const chunks = [
        chunk({
          role: "assistant",
          content: "",
          reasoning: "Let ",
          reasoning_details: [piece("Let ")],
        }),
        chunk({ content: "", reasoning: "me", reasoning_details: [piece("me")] }),
        chunk({ content: "", reasoning_details: [piece("", { signature: "S" })] }),
        chunk({ content: SAID }),
        finish("stop", { content: "", reasoning: null }),
      ];
      expect(shown(chunks)).toBe("Let me");
      const events = read(API, sse(chunks));
      const [part] = contentOf(collect(events));
      expect(part).toMatchObject({
        text: "Let me",
        extensions: { [API]: { reasoning_details: [piece("Let me", { signature: "S" })] } },
      });
      for (const given of [events, chatEvents(collect(events))]) {
        expect(contentOf(collect(given))[0]).toEqual(part as ChatPart);
        const written = write(API, given);
        expect(shown(written)).toBe("Let me");
        expect(contentOf(collect(read(API, sse(written))))[0]).toEqual(part as ChatPart);
      }
    }
  });

  test("a list goes on once: with the part that it begins, and a later one without a text in a chunk of its own", () => {
    const list = (data: string) => [{ type: "reasoning.encrypted", data }];
    const events = read(
      API,
      sse([
        chunk({ role: "assistant", reasoning_details: list("a") }),
        chunk({ reasoning_details: list("b") }),
        finish("stop"),
      ]),
    );
    expect(typesOf(events)).toBe("start part vendor part_end finish end");
    const lists = (given: readonly ChatStreamEvent[]) =>
      write(API, given).flatMap((event) => deltaOf(event).reasoning_details ?? []);
    expect(lists(events)).toEqual([...list("a"), ...list("b")]);
    expect(lists(chatEvents(collect(events)))).toEqual([...list("a"), ...list("b")]);
  });

  test("a part that begins with a text alone gets the list at its end", () => {
    const list = [{ type: "reasoning.encrypted", data: "x", index: 0 }];
    const events = read(
      API,
      sse([
        chunk({ reasoning: "a" }),
        chunk({ reasoning: "b", reasoning_details: list }),
        finish("stop"),
      ]),
    );
    const part = {
      type: "reasoning",
      api: API,
      field: "reasoning_details",
      text: "ab",
      extensions: { [API]: { reasoning_details: list } },
    } as ChatPart;
    // Its pieces come with the text of their chunk, and the list with the end.
    expect(events.filter((event) => event.type === "delta")).toEqual([
      { type: "delta", index: 0, field: "text", text: "a" },
      {
        type: "delta",
        index: 0,
        field: "text",
        text: "b",
        extensions: { [API]: { choices: [{ delta: { reasoning_details: list } }] } },
      },
    ]);
    expect(events.find((event) => event.type === "part_end")).toEqual({
      type: "part_end",
      index: 0,
      part,
    });
    expect(contentOf(collect(events))).toEqual([part]);
  });

  test("an unsigned text of Claude's or Gemini's, or without a format, stays out of a request, which their vendors would refuse", () => {
    const kept = [
      { type: TEXT, text: "a", format: "anthropic-claude-v1", signature: "A" },
      { type: "reasoning.encrypted", data: "b", format: "google-gemini-v1" },
      { type: TEXT, text: "c", format: "unknown" },
      { type: TEXT, text: "d", signature: "D" },
    ];
    const unsigned = [
      { type: TEXT, text: "e", format: "anthropic-claude-v1" },
      { type: TEXT, text: "f", format: "google-gemini-v1", signature: null },
      { type: TEXT, text: "g", signature: "" },
      { type: TEXT, text: "h", format: null },
    ];
    const list = [...kept, ...unsigned];
    const answer = whole({ content: SAID, reasoning: "abc", reasoning_details: list });
    const response = readChatResponse(API, answer);
    const seen: string[] = [];
    const fallback = (item: Unmapped) => {
      seen.push(`${item.kind} ${item.path} ${item.otherwise}`);
      return undefined;
    };
    expect(sentBack(contentOf(response), { fallback })).toEqual({
      role: "assistant",
      content: SAID,
      reasoning_details: kept,
    });
    expect(seen).toEqual(
      [4, 5, 6, 7].map((i) => `item messages[0].content[0].reasoning_details[${i}] drop`),
    );
    // A fallback can keep them all the same, but has no value of the form for them.
    const raw = ({ value }: Unmapped) => ({ raw: value });
    expect(sentBack(contentOf(response), { fallback: raw }).reasoning_details).toEqual(list);
    const replace = () => ({ replace: { type: "text", text: "" } });
    expect(failureOf(() => sentBack(contentOf(response), { fallback: replace })).code).toBe(
      "AI_INVALID",
    );
    // An answer has them all, since it isn't sent to the vendor.
    expect(writeChatResponse(API, response)).toEqual(answer);
    // An empty list stays one: some vendors want the field back.
    const cut = readChatResponse(API, whole({ content: null, reasoning_details: unsigned }));
    expect(sentBack(contentOf(cut))).toEqual({
      role: "assistant",
      content: null,
      reasoning_details: [],
    });
  });

  test("without its list, as dropExtensions() leaves it, the part stays out of a request", () => {
    const list = [{ type: TEXT, text: THOUGHT, format: "unknown" }];
    const body = {
      model: "m",
      messages: [{ role: "assistant", content: SAID, reasoning: THOUGHT, reasoning_details: list }],
    };
    const request = readChatRequest(API, body);
    const message = { role: "assistant", content: SAID };
    const dropped = dropExtensions(request);
    expect(writeChatRequest(API, dropped).messages).toEqual([message]);
    const seen: Unmapped[] = [];
    writeChatRequest(API, dropped, {
      fallback: (item) => {
        seen.push(item);
        return undefined;
      },
    });
    expect(seen.map(({ kind, path, otherwise }) => [kind, path, otherwise])).toEqual([
      ["item", "messages[0].content[0]", "drop"],
    ]);
    const keep = (api: string, key: string) => api === API && key === "reasoning_details";
    expect(writeChatRequest(API, dropExtensions(request, keep)).messages).toEqual([
      { ...message, reasoning_details: list },
    ]);
  });
});

// @decision .agents/decisions/261227_204509-ai-chat-of-other-vendors.md#reasoning-in-chat-completions
// @doc docs/reference/limits.md#rackuai
describe("the bounds of a stream's reasoning", () => {
  const push = (reader: ReturnType<typeof readChatStream>, delta: Json) =>
    reader.push({ data: JSON.stringify(chunk(delta)) });

  test("a reader holds 64 MiB of the text and the pieces of a stream's reasoning", () => {
    const text = "x".repeat(2 ** 20);
    for (const delta of [{ reasoning_content: text }, { reasoning_details: [{ data: text }] }]) {
      const reader = readChatStream(API);
      for (let i = 0; i < 63; i++) push(reader, delta);
      const failure = failureOf(() => {
        for (let i = 0; i < 2; i++) push(reader, delta);
      });
      expect(failure.code).toBe("AI_LIMIT");
    }
  });

  test("a collector counts what a part brings at its end, and not twice what came before", () => {
    const list = [{ type: "reasoning.encrypted", data: "x".repeat(500), index: 0 }];
    const text = "y".repeat(500);
    const events = read(
      API,
      sse([chunk({ reasoning: text }), chunk({ reasoning_details: list }), finish("stop")]),
    );
    const collected = (maxBytes: number) => {
      const collector = collectChat({ maxBytes });
      for (const event of events) collector.push(event);
      return collector.result();
    };
    expect(failureOf(() => collected(1000)).code).toBe("AI_LIMIT");
    expect(contentOf(collected(1400))).toHaveLength(1);
  });
});

// @decision .agents/decisions/261227_204509-ai-chat-of-other-vendors.md#lists-in-the-content-of-an-answer
// @doc docs/reference/ai.md#openai-chat-completions
// @doc docs/reference/ai.md#a-models-reasoning-in-chat-completions
describe("lists of chunks in an answer", () => {
  const reference = { type: "reference", reference_ids: [3] };
  const content = [
    { type: "text", text: "Oslo" },
    reference,
    { type: "thinking", thinking: [{ type: "text", text: THOUGHT }] },
    { type: "text", text: " is cold." },
    { type: "thinking", thinking: [reference] },
  ];
  const parts: ChatPart[] = [
    { type: "text", text: "Oslo" },
    { type: "vendor", api: API, value: reference },
    { type: "reasoning", api: API, field: "content", text: THOUGHT },
    { type: "text", text: " is cold." },
    { type: "vendor", api: API, value: { type: "thinking", thinking: [reference] } },
  ];

  test("each chunk is a part, those that racku doesn't know vendor parts, and all go back as they came", () => {
    const response = readChatResponse(API, whole({ content }));
    expect(contentOf(response)).toEqual(parts);
    expect(writeChatResponse(API, response)).toEqual(whole({ content }));
    expect(sentBack(parts)).toEqual({ role: "assistant", content });
    const events = read(
      API,
      sse([...content.map((item) => chunk({ content: [item] })), finish("stop")]),
    );
    expect(contentOf(collect(events))).toEqual(parts);
    expect(contentOf(collect(read(API, sse(write(API, events)))))).toEqual(parts);
    expect(contentOf(collect(read(API, sse(write(API, chatEvents(response))))))).toEqual(parts);
    // Another API has no equivalent for them.
    expect(failureOf(() => writeChatResponse("anthropic.messages", response)).code).toBe(
      "AI_UNMAPPED",
    );
  });

  test("in a stream, a thinking chunk goes on with the last one until a signature, another chunk, or a string comes", () => {
    const thought = (text: string, more: Json = {}): Json => ({
      content: [{ type: "thinking", thinking: [{ type: "text", text }], ...more }],
    });
    const deltas = [
      thought("a"),
      thought("b", { closed: true }),
      thought("c", { signature: "S" }),
      thought("d"),
      { content: [reference] },
      thought("e"),
      { content: "f" },
      thought("g", { signature: null }),
    ];
    const events = read(API, sse([...deltas.map((delta) => chunk(delta)), finish("stop")]));
    const response = collect(events);
    expect(
      contentOf(response).map((part) =>
        part.type === "reasoning"
          ? [part.text, part.signature]
          : part.type === "text"
            ? part.text
            : part.type,
      ),
    ).toEqual([["abc", "S"], ["d", undefined], "vendor", ["e", undefined], "f", ["g", undefined]]);
    // A gateway gives each chunk on as it came, its own fields included.
    const written = write(API, events).map((event) => deltaOf(event).content);
    expect(written).toContainEqual(thought("b", { closed: true }).content);
    expect(written).toContainEqual(thought("g", { signature: null }).content);
    expect(contentOf(collect(read(API, sse(write(API, events)))))).toEqual(contentOf(response));
  });

  // @doc docs/reference/ai.md#normalizations
  test("a list of texts alone is written as one string, and a refusal in it as the message's, as an answer of OpenAI's has them", () => {
    const texts = [
      { type: "text", text: "a" },
      { type: "refusal", refusal: "No." },
      { type: "text", text: "b" },
    ];
    const response = readChatResponse(API, whole({ content: texts }));
    expect(contentOf(response).map((part) => part.type)).toEqual(["text", "refusal", "text"]);
    expect(writeChatResponse(API, response)).toEqual(whole({ content: "ab", refusal: "No." }));
  });

  test("an image in an assistant message, which OpenAI's API doesn't have there, is a vendor part, and no other API takes it", () => {
    const image = { type: "image_url", image_url: { url: "https://example.com/p.png" } };
    const content = [{ type: "text", text: "Oslo" }, image];
    const body = { model: "m", messages: [{ role: "assistant", content }] };
    const request = readChatRequest(API, body);
    expect((request.messages[0] as ChatMessage).content[1]).toEqual({
      type: "vendor",
      api: API,
      value: image,
    });
    expect(writeChatRequest(API, request)).toEqual(body);
    for (const to of ["anthropic.messages", "openai.responses"] as const) {
      const failure = failureOf(() => writeChatRequest(to, { ...request, maxOutputTokens: 1 }));
      expect(failure.message).toBe(`${to} has no equivalent for messages[0].content[1]`);
    }
  });

  test("a call of a type that racku doesn't know, or that lacks its id, its name, or a string as its input, goes back among the calls", () => {
    const calls = [
      { id: "a", type: "later", later: {} },
      { type: "function", function: { name: "f", arguments: "{}" } },
      { type: "custom", custom: { name: "g", input: "x" } },
      { id: "b", type: "function", function: { arguments: "{}" } },
      { id: "c", type: "custom", custom: { name: "g" } },
      { id: "d", type: "function", function: { name: "f", arguments: {} } },
    ];
    const response = readChatResponse(API, whole({ content: null, tool_calls: calls }));
    expect(new Set(contentOf(response).map((part) => part.type))).toEqual(new Set(["vendor"]));
    expect(sentBack(contentOf(response))).toEqual({
      role: "assistant",
      content: null,
      tool_calls: calls,
    });
    expect(writeChatResponse(API, response)).toEqual(whole({ content: null, tool_calls: calls }));
  });
});

// @decision .agents/decisions/261227_204509-ai-chat-of-other-vendors.md#the-calls-of-a-stream
// @doc docs/reference/ai.md#openai-chat-completions
// @doc docs/reference/ai.md#normalizations
// @doc docs/reference/ai.md#streams-of-the-chat-apis
describe("the calls of a stream", () => {
  const call = (name: string, city: string, more: Json = {}): Json => ({
    function: { arguments: JSON.stringify({ city }), name },
    id: `call_${city}`,
    type: "function",
    ...more,
  });
  const signature = { google: { thought_signature: "SIG" } };
  const callsOf = (response: ChatResponse) =>
    contentOf(response).flatMap((part) =>
      part.type === "tool_call" ? [[part.id, part.name, part.input, part.extensions?.[API]]] : [],
    );

  test("without an index, or with null for one, a delta that names a function begins a call, and one that doesn't goes on with the last", () => {
    for (const none of [{}, { index: null }]) {
      const events = read(
        API,
        sse([
          chunk({
            role: "assistant",
            tool_calls: [call("weather", "Oslo", { extra_content: signature, ...none })],
          }),
          chunk({ role: "assistant", tool_calls: [call("weather", "Rome", none)] }),
          chunk({
            tool_calls: [
              {
                id: "",
                type: "function",
                function: { name: "clock", arguments: '{"at":' },
                ...none,
              },
            ],
          }),
          chunk({ tool_calls: [{ function: { arguments: '"noon"}' }, ...none }] }),
          finish("stop", { role: "assistant" }),
        ]),
      );
      const expected = [
        ["call_Oslo", "weather", '{"city":"Oslo"}', { extra_content: signature }],
        ["call_Rome", "weather", '{"city":"Rome"}', undefined],
        ["", "clock", '{"at":"noon"}', undefined],
      ];
      expect(callsOf(collect(events))).toEqual(expected);
      // Written, each delta has its call's index, and the first its own field.
      const written = write(API, events);
      const deltas = written.flatMap((event) => (deltaOf(event).tool_calls as Json[]) ?? []);
      const indexes = [...new Set(deltas.map((delta) => `${delta.index} ${delta.id ?? "-"}`))];
      expect(indexes).toEqual(["0 call_Oslo", "0 -", "1 call_Rome", "1 -", "2 ", "2 -"]);
      expect(callsOf(collect(read(API, sse(written))))).toEqual(expected);
      const [first] = sentBack(contentOf(collect(events))).tool_calls as Json[];
      expect(first).toEqual(call("weather", "Oslo", { extra_content: signature }));
    }
  });

  test("the first delta of a call fails without its id or its name, also one that has an index", () => {
    for (const [delta, call] of [
      [{ function: { arguments: "{}" } }, "a tool call"],
      [{ index: 0, function: { name: "f", arguments: "{}" } }, "tool call 0"],
      [{ index: 0, id: "a", function: { arguments: "{}" } }, "tool call 0"],
    ]) {
      const failure = failureOf(() => read(API, sse([chunk({ tool_calls: [delta] })])));
      expect([failure.code, failure.message]).toEqual([
        "AI_INVALID",
        `the first delta of ${call} lacks its id or name`,
      ]);
    }
  });

  test("the fields of a call's later delta stay with its event, and go on beside its arguments", () => {
    const events = read(
      API,
      sse([
        chunk({
          tool_calls: [
            { index: 0, id: "a", type: "function", function: { name: "f", arguments: "" } },
          ],
        }),
        chunk({
          tool_calls: [{ index: 0, function: { arguments: "{}" }, extra_content: signature }],
        }),
        finish("tool_calls"),
      ]),
    );
    expect(events.find((event) => event.type === "delta")).toEqual({
      type: "delta",
      index: 0,
      field: "input",
      text: "{}",
      extensions: {
        [API]: { choices: [{ delta: { tool_calls: [{ extra_content: signature }] } }] },
      },
    });
    expect(write(API, events).map(deltaOf)).toContainEqual({
      tool_calls: [{ index: 0, function: { arguments: "{}" }, extra_content: signature }],
    });
    // The response has the fields of the first delta, as those of a whole answer.
    expect(callsOf(collect(events))).toEqual([["a", "f", "{}", undefined]]);
  });

  test("the fields of each chunk of a list, the first one's too, stay with its event, and the collected part has none", () => {
    const deltas = ["It's ", "cold."].map((text, i) => ({ content: [{ type: "text", text, i }] }));
    const events = read(API, sse([...deltas.map((delta) => chunk(delta)), finish("stop")]));
    expect(events.filter((event) => event.type === "delta")).toEqual(
      ["It's ", "cold."].map((text, i) => ({
        type: "delta",
        index: 0,
        field: "text",
        text,
        extensions: { [API]: { choices: [{ delta: { content: [{ i }] } }] } },
      })),
    );
    expect(write(API, events).map(deltaOf).slice(1, 3)).toEqual(deltas);
    expect(contentOf(collect(events))).toEqual([{ type: "text", text: "It's cold." }]);
  });
});

// @decision .agents/decisions/261227_204509-ai-chat-of-other-vendors.md#thinking-blocks-without-a-signature
// @doc docs/reference/ai.md#normalizations
describe("thinking blocks of Messages", () => {
  test("a block has a signature, empty where a gateway gives none, whole and streamed", () => {
    const body = (block: Json) => ({
      id: "msg_1",
      type: "message",
      role: "assistant",
      model: "m",
      content: [block],
      stop_reason: "end_turn",
      stop_sequence: null,
      usage: { input_tokens: 1, output_tokens: 1 },
    });
    const block = { type: "thinking", thinking: THOUGHT, signature: "" };
    const { signature: _, ...bare } = block;
    for (const given of [block, bare]) {
      const response = readChatResponse("anthropic.messages", body(given));
      expect(writeChatResponse("anthropic.messages", response).content).toEqual([block]);
      const written = write("anthropic.messages", chatEvents(response));
      expect(written).toContainEqual({
        type: "content_block_start",
        index: 0,
        content_block: { ...block, thinking: "" },
      });
      const events = read("anthropic.messages", sse(written, false));
      const part = { type: "reasoning", api: "anthropic.messages", text: "", signature: "" };
      expect(events).toContainEqual({ type: "part", index: 0, part } as ChatStreamEvent);
      expect(contentOf(collect(events))).toEqual([{ ...part, text: THOUGHT } as ChatPart]);
    }
  });
});

const failed = { code: 502, message: "Provider disconnected", metadata: { error_type: "x" } };

// @decision .agents/decisions/261227_204509-ai-chat-of-other-vendors.md#errors-inside-answers
// @doc docs/reference/ai.md#errors-inside-answers
describe("errors inside answers", () => {
  const error = {
    message: failed.message,
    status: 502,
    type: "server",
    extensions: { [API]: { error: { code: 502, metadata: failed.metadata } } },
  };

  test("an error beside a chunk's choices ends the stream, first, in the middle, and before more chunks", () => {
    const broken = finish("error", { content: "" }, { error: failed });
    const before = chunk({ role: "assistant", content: "It's" });
    const late = chunk({}, { choices: [], usage: { prompt_tokens: 1 } });
    for (const [chunks, types] of [
      [[broken], "error"],
      [[before, broken], "start part delta error"],
      [[before, broken, late, before], "start part delta error"],
    ] as [Json[], string][]) {
      for (const done of [true, false]) {
        const events = read(API, sse(chunks, done));
        expect(typesOf(events)).toBe(done ? `${types} end` : types);
        const response = collect(events);
        expect(response.error).toMatchObject({ message: failed.message, status: 502 });
        expect(response.error?.type).toBe("server");
        expect(contentOf(response).length).toBe(chunks.length > 1 ? 1 : 0);
        // The chunk goes on with its choices.
        expect(write(API, events).at(-1)).toMatchObject(broken);
      }
    }
  });

  test("an error in a chunk's choice comes after what else the chunk brought, and in place of its finish", () => {
    for (const reason of ["error", "stop", null]) {
      const broken = chunk({ content: " 4" }, {}, { finish_reason: reason, error: failed });
      const events = read(API, sse([chunk({ content: "It's" }), broken, chunk({ content: "?" })]));
      expect(typesOf(events)).toBe("start part delta delta error end");
      const response = collect(events);
      expect(response.error).toEqual(error as AiError);
      expect(response.choices).toEqual([{ content: [{ type: "text", text: "It's 4" }] }]);
    }
  });

  test("a chunk that brings only its choice's error goes on as it came, and gives no start where it names no model", () => {
    const reasons = { finish_reason: "error", native_finish_reason: "error" };
    const broken = {
      id: "gen-1",
      provider: "P",
      choices: [{ index: 0, delta: {}, ...reasons, error: failed }],
    };
    for (const [before, types] of [
      [[], "error end"],
      [[chunk({ content: "It's" })], "start part delta error end"],
    ] as [Json[], string][]) {
      const events = read(API, sse([...before, broken]));
      expect(typesOf(events)).toBe(types);
      expect(write(API, events).at(-1)).toMatchObject({ ...broken, error: failed });
    }
    // As the first one, it gives its start apart, and the rest of it goes on with the error.
    for (const index of [0, 1]) {
      const choices = broken.choices.map((choice) => ({ ...choice, index }));
      const first = { model: "m", ...broken, choices };
      const events = read(API, sse([first]));
      expect(typesOf(events)).toBe("start error end");
      expect(events[0]).toEqual({ type: "start", id: "gen-1", model: "m" });
      expect(write(API, events).at(-1)).toEqual({ ...first, error: expect.anything() });
      expect(collect(events).error).toMatchObject({ message: failed.message, status: 502 });
    }
  });

  test("a whole answer keeps an error at the top, or in a choice, beside what came, and is written as it came", () => {
    const alone = { id: "gen-1", error: failed };
    const partial = whole({ content: "It's" }, { finish_reason: "error", error: failed });
    const beside = whole({ content: "It's" }, {}, { error: failed });
    for (const [body, choices] of [
      [alone, []],
      [partial, ["It's"]],
      [beside, ["It's"]],
    ] as [Json, string[]][]) {
      const response = readChatResponse(API, body);
      expect(response.error).toEqual(error as AiError);
      expect(
        response.choices.map((choice) =>
          choice.content.map((part) => (part.type === "text" ? part.text : part.type)).join(""),
        ),
      ).toEqual(choices);
      expect(writeChatResponse(API, response)).toMatchObject(body);
      // An API without a place for it fails, and so does this one once the answer's own report went.
      for (const [to, given] of [
        ["anthropic.messages", response],
        [API, dropExtensions(response)],
      ] as [ChatApi, ChatResponse][]) {
        const failure = failureOf(() => writeChatResponse(to, { ...given, model: "m" }));
        expect([failure.code, failure.message]).toEqual([
          "AI_UNMAPPED",
          `${to} has no equivalent for error`,
        ]);
      }
      // Only the answer that holds nothing else needs no model.
      if (choices.length === 0) continue;
      const failure = failureOf(() => writeChatResponse(API, { ...response, model: undefined }));
      expect(failure.message).toBe(`${API} has no equivalent for model`);
    }
  });

  test("an error at the top comes before those of the choices, the first of these before the others, and each before a cut finish reason", () => {
    const cut = { finish_reason: "network_error" };
    const broken = (message: string) => ({ finish_reason: "error", error: { ...failed, message } });
    for (const [first, second, more, message] of [
      [cut, broken("second"), {}, "second"],
      [broken("first"), broken("second"), {}, "first"],
      [cut, broken("second"), { error: { ...failed, message: "top" } }, "top"],
    ] as [Json, Json, Json, string][]) {
      const choices = (key: string) =>
        [first, second].map((given, index) => ({ index, [key]: { content: "a" }, ...given }));
      const body = { ...whole({}), choices: choices("message"), ...more };
      const events = read(API, sse([{ ...chunk({}), choices: choices("delta"), ...more }]));
      for (const response of [readChatResponse(API, body), collect(events)])
        expect(response.error).toMatchObject({ message, status: 502 });
    }
  });

  test("split into events, a failed answer gives what came, and its vendor's error in the last event alone", () => {
    const came = { content: "It's" };
    const cut = "start part delta part_end usage error";
    for (const [body, types] of [
      [whole(came, { finish_reason: "error", error: failed }), cut],
      [whole(came, { finish_reason: "stop", error: failed }), cut],
      [whole(came, { finish_reason: "error" }, { error: failed }), cut],
      [whole(came, {}, { error: failed }), "start part delta part_end finish usage error"],
      [{ id: "gen-1", created: 1, model: "m", error: failed }, "start error"],
    ] as [Json, string][]) {
      const response = readChatResponse(API, body);
      const events = chatEvents(response);
      expect(typesOf(events)).toBe(types);
      expect(events[0]).toEqual({ type: "start", id: "gen-1", model: "m", created: 1 });
      expect(events.at(-1)).toEqual({ type: "error", error: error as AiError });
      // The client of a gateway that streams it on finds the same.
      const again = collect(read(API, sse(write(API, events))));
      expect([contentOf(again), again.error]).toEqual([contentOf(response), response.error]);
    }
  });

  test("a body of the other two APIs that holds only an error is an answer without choices", () => {
    const envelope = {
      type: "error",
      error: { type: "api_error", message: "Down", error_type: "provider_unavailable" },
      request_id: "gen-1",
    };
    const messages = readChatResponse("anthropic.messages", envelope);
    expect(messages.choices).toEqual([]);
    expect(messages.error).toMatchObject({ message: "Down", type: "server" });
    // The writer of Messages has no place for an error, its own envelope included.
    const failure = failureOf(() =>
      writeChatResponse("anthropic.messages", { ...messages, model: "m" }),
    );
    expect(failure.message).toBe("anthropic.messages has no equivalent for error");
    const response = {
      id: "resp_1",
      status: "failed",
      error: { code: "server_error", message: "Down" },
      error_type: "server",
    };
    const responses = readChatResponse("openai.responses", response);
    expect(responses).toEqual({
      id: "resp_1",
      choices: [],
      error: { message: "Down", code: "server_error", type: "server" },
      extensions: { "openai.responses": { error_type: "server" } },
    });
    expect(writeChatResponse("openai.responses", responses)).toMatchObject({
      ...response,
      output: [],
    });
  });

  test("a stream of Responses can begin with response.failed, with a start only where it names a model, and only its end follows an error", () => {
    const response = {
      id: "resp_1",
      status: "failed",
      error: { code: "server_error", message: "Down" },
      error_type: "server",
    };
    const begun = (more: Json = {}) =>
      read(
        "openai.responses",
        sse([{ type: "response.failed", response: { ...response, ...more } }]),
      );
    const usage = { input_tokens: 3, output_tokens: 1, total_tokens: 4 };
    expect(begun({ usage })).toEqual([
      { type: "usage", usage: { inputTokens: 3, outputTokens: 1, totalTokens: 4 } },
      { type: "error", error: { message: "Down", code: "server_error", type: "server" } },
      { type: "end", extensions: { "openai.responses": { id: "resp_1", error_type: "server" } } },
    ]);
    for (const more of [{}, { output: [message] }])
      expect(writeChatResponse("openai.responses", collect(begun(more)))).toMatchObject({
        ...response,
        ...more,
      });
    const [start, ...rest] = begun({ model: "m" });
    expect(start).toEqual({ type: "start", id: "resp_1", model: "m" });
    expect(typesOf(rest)).toBe("error end");
    const plain = { type: "error", code: "server_error", message: "Down", param: null };
    const item = { type: "function_call", id: "fc_1", call_id: "c", name: "f", arguments: "" };
    const late = [
      { type: "response.output_item.added", output_index: 0, item },
      { type: "response.failed", response },
    ];
    expect(typesOf(read("openai.responses", sse([plain, ...late])))).toBe("error end");
  });

  // @doc docs/reference/ai.md#what-fails-without-a-fallback
  test("an error that another API's vendor reported fails in an answer of Chat Completions", () => {
    const error = { code: "server_error", message: "Down" };
    const body = { id: "resp_1", model: "m", status: "failed", error };
    const response = readChatResponse("openai.responses", body);
    expect(failureOf(() => writeChatResponse(API, response)).message).toBe(
      `${API} has no equivalent for error`,
    );
  });

  test("the fields in which Groq and MiniMax report theirs give no error, and stay the vendor's own fields", () => {
    for (const fields of [
      { x_groq: { id: "req_1", error: "stopped early" } },
      { base_resp: { status_code: 1002, status_msg: "too many requests" } },
    ]) {
      const extensions = { [API]: fields };
      const response = readChatResponse(API, whole({ content: "It's" }, {}, fields));
      expect([response.error, response.extensions]).toEqual([undefined, extensions]);
      // In a stream, they come with the event of their chunk.
      const said = chunk({ content: "It's" });
      const closed = read(API, sse([said, finish("stop", {}, fields)]));
      expect(typesOf(closed)).toBe("start part delta part_end finish end");
      expect(closed.at(-2)).toMatchObject({ type: "finish", extensions });
      expect(collect(closed).extensions).toEqual(extensions);
      // A chunk that holds nothing else is an event of its own, which no response has.
      const alone = read(API, sse([said, chunk({}, fields)]));
      expect(typesOf(alone)).toBe("start part delta vendor part_end end");
      expect(alone[3]).toMatchObject({ type: "vendor", api: API, value: fields });
      expect(collect(alone)).toEqual(collect(read(API, sse([said]))));
    }
  });

  test("an error without a code gets rate_limit_exceeded in an answer of Responses where that is its type, and server_error otherwise", () => {
    const api = "openai.responses";
    for (const [given, code] of [
      [{ type: "rate_limit" }, "rate_limit_exceeded"],
      [{ type: "overloaded" }, "server_error"],
      [{}, "server_error"],
      [{ type: "rate_limit", code: "slow_down" }, "slow_down"],
    ] as const) {
      const error: AiError = { ...given, message: "No" };
      const body = writeChatResponse(api, { model: "m", choices: [], error });
      const events = write(api, [
        { type: "start", model: "m" },
        { type: "error", error },
      ]);
      const { response } = events.at(-1) as { response: Json };
      for (const written of [body, response])
        expect(written).toMatchObject({ status: "failed", error: { code, message: "No" } });
    }
  });

  test("an error of Responses has the type of its code, also in a stream's own event of an error", () => {
    const api = "openai.responses";
    for (const [code, typed] of [
      ["rate_limit_exceeded", { type: "rate_limit" }],
      ["server_error", { type: "server" }],
      ["invalid_prompt", {}],
    ] as const) {
      const error = { code, message: "No", param: null };
      const failure = { code, message: "No", ...typed };
      const response = { id: "resp_1", model: "m", status: "failed", error };
      expect(readChatResponse(api, response).error).toEqual(failure as AiError);
      for (const event of [
        { type: "error", ...error },
        { type: "error", error },
        { type: "response.failed", response },
      ])
        expect(read(api, sse([event]))).toContainEqual({
          type: "error",
          error: failure as AiError,
        });
    }
    // A type that the error names comes first.
    const named = { type: "timeout_error", code: "server_error", message: "No" };
    expect(read(api, sse([{ type: "error", error: named }]))).toContainEqual({
      type: "error",
      error: { type: "timeout", code: "server_error", message: "No" },
    });
  });

  test("an error that comes first, or alone, reaches the client of each API, also where nothing names a model", async () => {
    const limited = { code: "rate_limit_exceeded", message: "Slow down" };
    const envelope = {
      type: "error",
      error: { type: "rate_limit_error", message: limited.message },
    };
    const response = { id: "resp_1", status: "failed", error: limited };
    const usage = { input_tokens: 3, output_tokens: 1, total_tokens: 4 };
    /** A body of each API, and events that begin a stream of it. */
    const failures: [ChatApi, Json, Json[]][] = [
      [
        API,
        { error: limited },
        [
          { error: limited },
          { choices: [{ index: 0, delta: {}, finish_reason: "error", error: limited }] },
        ],
      ],
      ["anthropic.messages", envelope, [envelope]],
      [
        "openai.responses",
        response,
        [
          { type: "error", ...limited, param: null },
          { type: "response.failed", response },
          { type: "response.failed", response: { ...response, usage } },
        ],
      ],
    ];
    for (const [from, body, firsts] of failures) {
      for (const to of APIS) {
        const written = [JSON.stringify(write(to, chatEvents(readChatResponse(from, body))))];
        for (const first of firsts) {
          const source = new Response(sse([first])).body as ReadableStream<Uint8Array>;
          written.push(await new Response(source.pipeThrough(convertChatStream(from, to))).text());
        }
        for (const text of written) {
          expect(text).toContain(limited.message);
          expect(text).not.toContain("no equivalent");
        }
      }
    }
  });

  // @doc docs/reference/ai.md#errors-of-the-chat-apis
  test("a code that is an HTTP status gives an error its status and its type, where no other is known", () => {
    for (const [code, type] of [
      [401, "authentication"],
      [429, "rate_limit"],
      [503, "overloaded"],
      [524, "timeout"],
      [529, "overloaded"],
      [507, "server"],
      [418, undefined],
    ] as const) {
      const body = { error: { code, message: "No" } };
      const expected = {
        message: "No",
        status: code,
        ...(type === undefined ? {} : { type }),
        extensions: { [API]: { error: { code } } },
      };
      expect(readError(API, body)).toEqual(expected as never);
      // The answer's own status comes first.
      expect(readError(API, body, 400)).toMatchObject({ status: 400, type: "invalid_request" });
      expect(readError(API, "<html>", code).type).toEqual(type as never);
    }
    for (const code of [200, 1302, 399, 600, 502.5, "502"]) {
      expect(readError(API, { error: { code, message: "No" } }).status).toBeUndefined();
    }
  });
});

// @decision .agents/decisions/261227_204509-ai-chat-of-other-vendors.md#finish-reasons-of-other-vendors
// @doc docs/reference/ai.md#errors-inside-answers
// @doc docs/reference/ai.md#normalizations
// @doc docs/reference/ai.md#stop-reasons
describe("finish reasons of other vendors", () => {
  test("finish reasons with which a vendor says that it cut the answer are errors, after what came", () => {
    for (const reason of [
      "error",
      "network_error",
      "insufficient_system_resource",
      "aborted",
      "abort",
      "server_interrupted",
    ]) {
      const cut: AiError = {
        type: "server",
        code: reason,
        message: `the vendor cut the answer, with the finish_reason "${reason}"`,
      };
      const body = whole({ content: "It's" }, { finish_reason: reason });
      const response = readChatResponse(API, body);
      expect(response.error).toEqual(cut);
      expect(response.choices[0]?.stopReason).toBeUndefined();
      expect(writeChatResponse(API, response)).toEqual(body);
      const usage = { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 };
      const events = read(
        API,
        sse([chunk({ content: "It" }), finish(reason, { content: "'s" }, { usage })]),
      );
      expect(typesOf(events)).toBe("start part delta delta usage error end");
      const collected = collect(events);
      expect(collected.error).toEqual(cut);
      expect(contentOf(collected)).toEqual([{ type: "text", text: "It's" }]);
      expect(collected.usage).toEqual({ inputTokens: 3, outputTokens: 2, totalTokens: 5 });
      expect((write(API, events).at(-1) as { error: Json }).error).toMatchObject({ code: reason });
    }
  });

  test("an answer with several choices fails as a whole when its vendor cut one of them", () => {
    const choice = (index: number, finish_reason: string) => ({
      index,
      message: { role: "assistant", content: `${index}` },
      finish_reason,
    });
    const body = { id: "gen-1", model: "m", choices: [choice(0, "stop"), choice(1, "aborted")] };
    const response = readChatResponse(API, body);
    expect(response.error).toMatchObject({ type: "server", code: "aborted" });
    expect(response.choices.map((given) => given.content.length)).toEqual([1, 1]);
    const events = read(
      API,
      sse([
        chunk({ content: "0" }, {}, { index: 1, finish_reason: "aborted" }),
        chunk({ content: "1" }),
        finish("stop"),
      ]),
    );
    expect(typesOf(events)).toBe("start part delta error end");
  });

  test("other vendors' names for a full context, a filter, and the end are stop reasons, any other is none, and each stays an extension field", () => {
    for (const [reason, stopReason] of [
      ["model_length", "context_limit"],
      ["model_context_window_exceeded", "context_limit"],
      ["sensitive", "content_filter"],
      ["eos", "end"],
      ["repetition", undefined],
    ] as const) {
      const body = whole({ content: "It's" }, { finish_reason: reason });
      const response = readChatResponse(API, body);
      expect(response.choices[0]?.stopReason).toBe(stopReason);
      expect(response.choices[0]?.extensions?.[API]).toEqual({ finish_reason: reason });
      expect(response.error).toBeUndefined();
      expect(writeChatResponse(API, response)).toEqual(body);
      const events = read(API, sse([chunk({ content: "It's" }), finish(reason)]));
      expect(collect(events).choices[0]?.stopReason).toBe(stopReason);
      const written = write(API, events).at(-1) as { choices: Json[] };
      expect(written.choices[0]?.finish_reason).toBe(reason);
    }
  });

  test("stop in a choice that holds a call for an agent to run is the stop reason tool_calls, and goes back as it came", () => {
    const call = { id: "a", type: "function", function: { name: "f", arguments: "{}" } };
    // A call of a type that the form lacks is a vendor part, which no agent runs.
    const later = { id: "b", type: "later", later: {} };
    const custom = { id: "c", type: "custom", custom: { name: "g", input: "x" } };
    for (const [tool_calls, stopReason] of [
      [[call], "tool_calls"],
      [[custom], "tool_calls"],
      [[later, call], "tool_calls"],
      [[later], "end"],
    ] as const) {
      const body = whole({ content: null, tool_calls });
      const response = readChatResponse(API, body);
      expect(response.choices[0]?.stopReason).toBe(stopReason);
      expect(writeChatResponse(API, response)).toEqual(body);
    }
    // Its closing chunk comes twice, as OpenRouter's does.
    const events = read(
      API,
      sse([chunk({ tool_calls: [{ index: 0, ...call }] }), finish("stop"), finish("stop")]),
    );
    const response = collect(events);
    expect(response.choices[0]?.stopReason).toBe("tool_calls");
    expect(write(API, events).at(-1)).toMatchObject({ choices: [{ finish_reason: "stop" }] });
    expect(writeChatResponse("anthropic.messages", response).stop_reason).toBe("tool_use");
    expect(readChatResponse(API, whole({ content: SAID })).choices[0]?.stopReason).toBe("end");
  });
});

// @decision .agents/decisions/261227_204509-ai-chat-of-other-vendors.md#closing-marks
// @doc docs/reference/ai.md#normalizations
// @doc docs/reference/ai.md#streams-of-the-chat-apis
describe("[DONE]", () => {
  test("in a stream of Responses or of Messages it gives no event, before its end and after, and doesn't end one that was cut", () => {
    const message = { id: "msg_1", type: "message", role: "assistant", content: [], model: "m" };
    const streams: [ChatApi, Json[]][] = [
      [
        "anthropic.messages",
        [
          { type: "message_start", message },
          { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: {} },
          { type: "message_stop" },
        ],
      ],
      [
        "openai.responses",
        [
          { type: "response.created", response: { id: "resp_1", model: "m", output: [] } },
          {
            type: "response.completed",
            response: { id: "resp_1", model: "m", status: "completed", output: [] },
          },
        ],
      ],
    ];
    for (const [api, events] of streams) {
      const expected = read(api, sse(events, false));
      expect(read(api, sse(events))).toEqual(expected);
      const [first, ...rest] = events;
      expect(read(api, sse([first]) + sse(rest, false))).toEqual(expected);
      const failure = failureOf(() => read(api, sse(events.slice(0, -1))));
      expect(failure.code).toBe("AI_INVALID");
    }
  });

  test("a stream that a gateway closes with it converts to the end", async () => {
    const created = { id: "resp_1", model: "m", created_at: 1, output: [] };
    const events = [
      { type: "response.created", response: created },
      { type: "response.completed", response: { ...created, status: "completed" } },
    ];
    const source = new Response(sse(events)).body as ReadableStream<Uint8Array>;
    const converted = source.pipeThrough(convertChatStream("openai.responses", API));
    const text = await new Response(converted).text();
    expect(text).toContain('"finish_reason":"stop"');
    expect(text).not.toContain("error");
    expect(text.trimEnd().endsWith("data: [DONE]")).toBe(true);
  });
});

// @decision .agents/decisions/261227_204509-ai-chat-of-other-vendors.md#fields-that-set-nothing
// @doc docs/reference/ai.md#what-fails-without-a-fallback
describe("another API's fields that set nothing", () => {
  /** An answer whose vendor gives such fields, whole and as a stream of the form's events. */
  const answers = (api: ChatApi, fields: Json): [ChatResponse, ChatStreamEvent[]] => {
    const { whole, stream } =
      api === "anthropic.messages"
        ? messagesAnswer([{ type: "text", text: SAID }], "end_turn")
        : responsesAnswer({ ...message, status: "completed" });
    const events = (stream as Json[]).map((event) => {
      const key = ["message", "response"].find((name) => event[name] !== undefined);
      return key === undefined
        ? event
        : { ...event, [key]: { ...(event[key] as Json), ...fields } };
    });
    return [readChatResponse(api, { ...whole, ...fields }), read(api, sse(events, false))];
  };

  test("are left out of answers and streams, with null and background: false, and fail with any other value", () => {
    for (const [from, to, fields, set] of [
      ["anthropic.messages", API, { container: null }, { container: { id: "c" } }],
      ["anthropic.messages", "openai.responses", { container: null }, { mcp_servers: [] }],
      ["openai.responses", API, { background: false, prompt: null }, { background: true }],
      [
        "openai.responses",
        "anthropic.messages",
        { background: false, prompt: null },
        { background: true },
      ],
    ] as [ChatApi, ChatApi, Json, Json][]) {
      const [response, events] = answers(from, fields);
      for (const written of [writeChatResponse(to, response), write(to, events)]) {
        const text = JSON.stringify(written);
        expect(text).toContain(SAID);
        for (const field of Object.keys(fields)) expect(text).not.toContain(`"${field}"`);
      }
      const [given, streamed] = answers(from, set);
      const [field] = Object.keys(set);
      for (const [run, path] of [
        [() => writeChatResponse(to, given), ""],
        [() => write(to, streamed), "start."],
      ] as const)
        expect(failureOf(run).message).toBe(
          `${to} has no equivalent for ${path}extensions["${from}"].${field}`,
        );
    }
  });

  test("a fallback is still asked about them, by the writers of the decision APIs too", () => {
    const asked: Record<string, string> = {};
    const fallback = ({ path, otherwise }: Unmapped): undefined => {
      asked[path] = otherwise;
    };
    writeChatResponse(API, answers("anthropic.messages", { container: null })[0], { fallback });
    for (const [api, http, field] of [
      ["typesafe.systemone", typesafeScore, "assets"],
      ["perplexity.decisions", perplexityRequest, "mode"],
    ] as const) {
      const given = { ...http, body: { ...(http.body as Json), [field]: null } };
      writeDecisionRequest("cloudflare.clef", readDecisionRequest(api, given), { fallback });
    }
    expect(asked).toMatchObject({
      'extensions["anthropic.messages"].container': "drop",
      'extensions["typesafe.systemone"].assets': "drop",
      'extensions["perplexity.decisions"].mode': "drop",
    });
  });
});

// --- Agents against vendors that refuse what the real ones refuse -----------------------------

interface FakeVendor {
  api: ChatApi;
  /** The answer that calls the tool, and the one after its result, whole and streamed. */
  answers: { whole: Json; stream: unknown[] }[];
  /** Why the vendor refuses a request, if it does, from the message of its first answer. */
  refuses(message: Json): string | undefined;
}

const input = JSON.stringify({ city: "Oslo" });
const toolCall = {
  id: "call_1",
  type: "function",
  function: { name: "weather", arguments: input },
};
const [asks, answers] = [{ finish_reason: "tool_calls" }, whole({ content: SAID })];
const says = [chunk({ role: "assistant", content: SAID }), finish("stop")];
const claude = { format: "anthropic-claude-v1", index: 0 };
const signed = [{ type: "reasoning.text", text: THOUGHT, signature: "SIG", ...claude }];
const gemini = { ...toolCall, extra_content: { google: { thought_signature: "SIG" } } };
const usage = { input_tokens: 1, output_tokens: 1 };
const block = { type: "tool_use", id: "call_1", name: "weather" };
const item = { type: "function_call", id: "fc_1", call_id: "call_1", name: "weather" };
const text = { type: "output_text", text: SAID, annotations: [] };
const message = { type: "message", id: "msg_1", role: "assistant", content: [text] };

/** An answer of Messages, whole and streamed, whose signatures are empty, and whose stream [DONE] ends. */
const messagesAnswer = (content: Json[], stop_reason: string): FakeVendor["answers"][number] => {
  const head = { id: "msg_1", type: "message", role: "assistant", model: "m" };
  const tail = { stop_sequence: null, usage };
  return {
    whole: { ...head, content, stop_reason, ...tail },
    stream: [
      { type: "message_start", message: { ...head, content: [], stop_reason: null, ...tail } },
      ...content.flatMap((given, index) => {
        const [key, delta, empty] =
          given.type === "thinking"
            ? ["thinking", "thinking_delta", ""]
            : given.type === "text"
              ? ["text", "text_delta", ""]
              : ["input", "input_json_delta", {}];
        const value = given[key as string];
        const pieces =
          key === "input" ? { partial_json: JSON.stringify(value) } : { [key as string]: value };
        return [
          {
            type: "content_block_start",
            index,
            content_block: { ...given, [key as string]: empty },
          },
          { type: "content_block_delta", index, delta: { type: delta, ...pieces } },
          { type: "content_block_stop", index },
        ];
      }),
      { type: "message_delta", delta: { stop_reason, stop_sequence: null }, usage },
      { type: "message_stop" },
    ],
  };
};

/** An answer of Responses with one output item, whole and streamed. */
const responsesAnswer = (output: Json): FakeVendor["answers"][number] => {
  const body = { id: "resp_1", object: "response", created_at: 1, model: "m" };
  const done = { ...body, status: "completed", output: [output], usage };
  const events: Json[] =
    output.type === "message"
      ? [
          {
            type: "response.output_item.added",
            output_index: 0,
            item: { ...output, content: [] },
          },
          {
            type: "response.content_part.added",
            output_index: 0,
            content_index: 0,
            part: { ...text, text: "" },
          },
          {
            type: "response.output_text.delta",
            output_index: 0,
            content_index: 0,
            delta: SAID,
          },
        ]
      : [
          {
            type: "response.output_item.added",
            output_index: 0,
            item: { ...output, arguments: "" },
          },
          { type: "response.function_call_arguments.delta", output_index: 0, delta: input },
        ];
  return {
    whole: done,
    stream: [
      { type: "response.created", response: { ...body, status: "in_progress", output: [] } },
      ...events,
      { type: "response.output_item.done", output_index: 0, item: output },
      { type: "response.completed", response: done },
    ],
  };
};

const FAKES: Record<string, FakeVendor> = {
  DeepSeek: {
    api: API,
    answers: [
      {
        whole: whole({ content: "", reasoning_content: THOUGHT, tool_calls: [toolCall] }, asks),
        stream: [
          chunk({ role: "assistant", content: null, reasoning_content: "" }),
          chunk({ content: null, reasoning_content: THOUGHT.slice(0, 9) }),
          chunk({ content: null, reasoning_content: THOUGHT.slice(9) }),
          chunk({ tool_calls: [{ index: 0, ...toolCall }] }),
          finish("tool_calls", { content: "", reasoning_content: null }),
        ],
      },
      { whole: answers, stream: says },
    ],
    refuses: (message) =>
      message.reasoning_content === THOUGHT
        ? undefined
        : "The `reasoning_content` in the thinking mode must be passed back to the API.",
  },
  "Claude behind OpenRouter": {
    api: API,
    answers: [
      {
        whole: whole(
          { content: null, reasoning: THOUGHT, reasoning_details: signed, tool_calls: [toolCall] },
          asks,
        ),
        stream: [
          chunk({
            role: "assistant",
            content: "",
            reasoning: THOUGHT,
            reasoning_details: [{ type: "reasoning.text", text: THOUGHT, ...claude }],
          }),
          chunk({
            role: "assistant",
            content: "",
            reasoning_details: [{ type: "reasoning.text", signature: "SIG", ...claude }],
          }),
          chunk({ role: "assistant", content: null, tool_calls: [{ index: 0, ...toolCall }] }),
          finish("tool_calls", { role: "assistant", content: "", reasoning: null }),
          finish("tool_calls", { role: "assistant", content: "" }, { usage: {} }),
        ],
      },
      { whole: answers, stream: says },
    ],
    // A text without its details would become a thinking block without a signature.
    refuses: (message) =>
      message.reasoning === undefined && Bun.deepEquals(message.reasoning_details, signed)
        ? undefined
        : "Invalid `signature` in `thinking` block",
  },
  Mistral: {
    api: API,
    answers: [
      {
        whole: whole(
          {
            content: [{ type: "thinking", thinking: [{ type: "text", text: THOUGHT }] }],
            tool_calls: [toolCall],
          },
          asks,
        ),
        stream: [
          chunk({ role: "assistant", content: "" }),
          chunk({ content: [{ type: "thinking", thinking: [{ type: "text", text: THOUGHT }] }] }),
          finish("tool_calls", { content: "", tool_calls: [{ index: 0, ...toolCall }] }),
        ],
      },
      { whole: answers, stream: says },
    ],
    refuses: (message) =>
      Bun.deepEquals(message.content, [
        { type: "thinking", thinking: [{ type: "text", text: THOUGHT }] },
      ])
        ? undefined
        : "the assistant message isn't as it came",
  },
  Gemini: {
    api: API,
    answers: [
      {
        whole: whole({ tool_calls: [gemini] }, asks),
        // Each call comes whole, in a chunk of its own, without an index.
        stream: [chunk({ role: "assistant", tool_calls: [gemini] }), finish("stop")],
      },
      { whole: answers, stream: says },
    ],
    refuses: (message) =>
      Bun.deepEquals(message.tool_calls, [gemini])
        ? undefined
        : "Function call is missing a thought_signature in functionCall parts.",
  },
  "a gateway's Messages": {
    api: "anthropic.messages",
    answers: [
      messagesAnswer(
        [
          { type: "thinking", thinking: THOUGHT, signature: "" },
          { ...block, input: { city: "Oslo" } },
        ],
        "tool_use",
      ),
      messagesAnswer([{ type: "text", text: SAID }], "end_turn"),
    ],
    refuses: (message) => {
      const [first] = message.content as Json[];
      return first?.type === "thinking" && first.signature === ""
        ? undefined
        : "messages.1.content.0.signature: expected string, received undefined";
    },
  },
  "a gateway's Responses": {
    api: "openai.responses",
    answers: [
      responsesAnswer({ ...item, arguments: input, status: "completed" }),
      responsesAnswer({ ...message, status: "completed" }),
    ],
    refuses: (given) => (given.type === "function_call" ? undefined : "the call is missing"),
  },
};

// @decision .agents/decisions/261227_204509-ai-chat-of-other-vendors.md#reasoning-in-chat-completions
// @doc docs/reference/ai.md#a-models-reasoning-in-chat-completions
describe("agents at other vendors", () => {
  let server: ReturnType<typeof Bun.serve>;
  const settingOf = (name: string): AiVendor => ({
    api: FAKES[name]?.api ?? API,
    url: `${server.url.origin}/${encodeURIComponent(name)}`,
    model: "m",
  });

  /** Answers to the bodies of the next requests, which come in place of the vendor's. */
  const script: ((body: Json) => Response)[] = [];

  beforeAll(() => {
    server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const body = (await request.json()) as Json;
        const scripted = script.shift();
        if (scripted !== undefined) return scripted(body);
        const name = decodeURIComponent(new URL(request.url).pathname.split("/")[1] as string);
        const fake = FAKES[name] as FakeVendor;
        // The input of Responses is a string while it is one text.
        const history = [body.messages ?? body.input].flat() as (Json | string)[];
        const earlier = history.find(
          (entry): entry is Json =>
            typeof entry !== "string" && (entry.role === "assistant" || "call_id" in entry),
        );
        const refusal = earlier === undefined ? undefined : fake.refuses(earlier);
        if (refusal !== undefined)
          return Response.json({ error: { message: refusal } }, { status: 400 });
        const answer = fake.answers[earlier === undefined ? 0 : 1];
        if (body.stream !== true) return Response.json(answer?.whole);
        return eventStream(answer?.stream ?? []);
      },
    });
  });
  afterAll(() => server.stop(true));

  /** The guide's code for the messages of another model, and for the request of a gateway's client. */
  let guide: {
    forAnotherModel(said: ChatMessage[], deepSeek?: boolean): ChatMessage[];
    fromClient(body: unknown): ChatRequest;
  };

  beforeAll(async () => {
    const rewriting = guideBlock("function forAnotherModel(");
    const keeping = guideBlock('key === "extra_content"');
    guide = await load(`${rewriting.imports}
import { readChatRequest } from "racku/ai";
${rewriting.code}
function fromClient(body: unknown) {
${keeping.code}
  return form;
}
export { forAnotherModel, fromClient };
`);
  }, 60_000);

  const eventStream = (events: readonly unknown[], done = true): Response =>
    new Response(sse(events, done), { headers: { "content-type": "text/event-stream" } });

  const run = (
    name: string,
    stream: boolean,
    { retries = [], ...hooks }: AgentHooks & { retries?: number[] } = {},
  ) =>
    agent({
      model: {
        complete: (request, options) => sendChat(settingOf(name), request, options),
        stream: (request, options) => streamChat(settingOf(name), request, options),
      },
      stream,
      hooks,
      limits: { retries },
      request: { maxOutputTokens: 100 },
      tools: [{ name: "weather", run: () => "4 degrees" }],
    }).run("How cold is it in Oslo?").done;

  const question: ChatRequest = {
    maxOutputTokens: 1,
    messages: [{ role: "user", content: [{ type: "text", text: "?" }] }],
  };

  for (const name of Object.keys(FAKES)) {
    test(`an agent at ${name} takes its second step, streamed and not`, async () => {
      for (const result of await Promise.all([run(name, true), run(name, false)])) {
        expect(result).toMatchObject({ status: "done", text: SAID });
        expect(result.state.steps).toBe(2);
      }
    });
  }

  // @decision .agents/decisions/261227_204509-ai-chat-of-other-vendors.md#documentation
  // @doc docs/guides/ai.md#conversations
  test("a conversation with another vendor goes on at DeepSeek, once the app has rewritten its messages", async () => {
    const next: ChatMessage = { role: "user", content: [{ type: "text", text: "And in Rome?" }] };
    const ask = (messages: ChatMessage[]) => {
      script.push(({ messages: given }) =>
        (given as Json[]).some(
          ({ role, reasoning_content }) =>
            role === "assistant" && typeof reasoning_content !== "string",
        )
          ? Response.json({ error: { message: "reasoning_content is missing" } }, { status: 400 })
          : Response.json(answers),
      );
      return sendChat(settingOf("DeepSeek"), { messages: [...messages, next] });
    };
    for (const name of ["Claude behind OpenRouter", "Mistral", "Gemini", "a gateway's Messages"]) {
      const { messages } = (await run(name, false)).state;
      const refused = await ask(messages).catch((error: RackError) => error);
      expect(refused).toMatchObject({ code: "AI_VENDOR", message: "reasoning_content is missing" });
      expect(contentOf(await ask(guide.forAnotherModel(messages, true)))).toEqual([
        { type: "text", text: SAID },
      ]);
      // At any other vendor, nothing of the last model's goes on.
      const rewritten = guide.forAnotherModel(messages);
      const request = writeChatRequest(API, { model: "m", messages: rewritten });
      expect(request.messages).toMatchObject([
        { role: "user" },
        { role: "assistant", content: null, tool_calls: [toolCall] },
        { role: "tool" },
        { role: "assistant", content: SAID },
      ]);
      expect(JSON.stringify(request)).not.toMatch(/reasoning|thinking|SIG/);
    }
  });

  // @decision .agents/decisions/261227_204509-ai-chat-of-other-vendors.md#documentation
  // @doc docs/guides/ai.md#conversations
  test("a hook that rewrites the messages takes the new model's reasoning away too, which its vendor refuses", async () => {
    const beforeModel = (request: ChatRequest): ChatRequest => ({
      ...request,
      messages: guide.forAnotherModel(request.messages as ChatMessage[]),
    });
    const result = await run("DeepSeek", true, { beforeModel });
    expect(result).toMatchObject({ status: "failed", error: { code: "AI_VENDOR" } });
    expect(result.error?.message).toContain("must be passed back to the API");
    expect(result.state.steps).toBe(1);
  });

  // @decision .agents/decisions/261227_204509-ai-chat-of-other-vendors.md#documentation
  // @doc docs/guides/ai.md#trust
  test("a gateway keeps by their names the fields that its vendor wants back, and none of the others", () => {
    for (const name of ["Gemini", "Claude behind OpenRouter"]) {
      const { answers, refuses } = FAKES[name] as FakeVendor;
      const { whole } = answers[0] as FakeVendor["answers"][number];
      const [{ message: said }] = whole.choices as [{ message: Json }];
      // Fields that no gateway wants from its client.
      const own = { service_tier: "priority", messages: [{ ...said, prefix: true }] };
      const sent = (form: ChatRequest): Json => writeChatRequest(API, { ...form, model: "m" });
      const messageOf = (body: Json) => (body.messages as Json[])[0] as Json;
      const kept = sent(guide.fromClient(own));
      expect(refuses(messageOf(kept))).toBeUndefined();
      expect(JSON.stringify(kept)).not.toMatch(/service_tier|prefix/);
      const dropped = sent(dropExtensions(readChatRequest(API, own)));
      expect(refuses(messageOf(dropped))).toBeString();
    }
  });

  // @decision .agents/decisions/261227_204509-ai-chat-of-other-vendors.md#errors-inside-answers
  // @doc docs/reference/ai.md#errors-inside-answers
  test("an agent tries again after an answer that the vendor cut, and fails with the vendor's error in the end", async () => {
    const name = "DeepSeek";
    const said = chunk({ role: "assistant", content: "It's" });
    const cuts: [boolean, () => Response][] = [
      [true, () => eventStream([said, finish("error", { content: "" }, { error: failed })])],
      [true, () => eventStream([finish("error", { content: "" }, { error: failed })])],
      [true, () => eventStream([said, finish("insufficient_system_resource")])],
      [false, () => Response.json({ error: failed })],
      [false, () => Response.json(whole({ content: "It's" }, { finish_reason: "error" }))],
    ];
    for (const [stream, cut] of cuts) {
      script.push(cut);
      const again = await run(name, stream, { retries: [1] });
      expect(again).toMatchObject({ status: "done", text: SAID });
      script.push(cut, cut);
      const result = await run(name, stream, { retries: [1] });
      expect(result).toMatchObject({ status: "failed", error: { code: "AI_VENDOR" } });
    }
  });

  // @decision .agents/decisions/261227_204509-ai-chat-of-other-vendors.md#errors-inside-answers
  // @doc docs/guides/ai.md#vendors
  // @doc docs/reference/ai.md#errors-inside-answers
  // @doc docs/reference/ai.md#failures
  // @doc docs/reference/ai.md#request-functions
  // @doc docs/reference/errors.md#codes-of-rackuai
  test("sendChat() fails with AI_VENDOR for an answer of any of the three APIs that holds an error", async () => {
    const response = { status: "failed", error: { code: "server_error", message: "Down" } };
    const cases: [string, Json, string][] = [
      ["DeepSeek", { error: failed }, failed.message],
      ["DeepSeek", whole({ content: "It's" }, { error: failed }), failed.message],
      [
        "a gateway's Messages",
        { type: "error", error: { type: "api_error", message: "Down" }, request_id: null },
        "Down",
      ],
      ["a gateway's Responses", { id: "resp_1", ...response }, "Down"],
      ["a gateway's Responses", { id: "resp_1", ...response, output: [message] }, "Down"],
    ];
    for (const [name, body, said] of cases) {
      script.push(() => Response.json(body));
      const thrown = await sendChat(settingOf(name), question).catch((error: RackError) => error);
      if (!(thrown instanceof RackError)) throw new Error("it didn't fail");
      const { error } = thrown.data as { error: AiError };
      expect([thrown.code, error.message, error.type]).toEqual(["AI_VENDOR", said, "server"]);
    }
  });

  // @decision .agents/decisions/261227_204509-ai-chat-of-other-vendors.md#errors-inside-answers
  // @doc docs/guides/ai.md#vendors
  // @doc docs/reference/ai.md#errors-inside-answers
  // @doc docs/reference/ai.md#request-functions
  test("streamChat() gives an error of any of the three APIs as an event, after what came", async () => {
    const head = { id: "msg_1", type: "message", role: "assistant", content: [], model: "m" };
    const begun = { id: "resp_1", model: "m", created_at: 1, output: [] };
    const error = { code: "server_error", message: "Down" };
    const cases: [string, Json[], string][] = [
      [
        "DeepSeek",
        [chunk({ content: "It's" }), finish("error", { content: "" }, { error: failed })],
        "start part delta error end",
      ],
      [
        "a gateway's Messages",
        [
          { type: "message_start", message: head },
          { type: "error", error: { type: "api_error", message: "Down" } },
        ],
        "start error",
      ],
      [
        "a gateway's Responses",
        [
          { type: "response.created", response: begun },
          { type: "response.failed", response: { ...begun, status: "failed", error } },
        ],
        "start error end",
      ],
    ];
    for (const [name, events, types] of cases) {
      script.push(() => eventStream(events));
      const received = await Array.fromAsync(await streamChat(settingOf(name), question));
      expect(typesOf(received)).toBe(types);
      const [given] = received.filter((event) => event.type === "error");
      expect(given?.error).toMatchObject({ type: "server" });
    }
  });
});
