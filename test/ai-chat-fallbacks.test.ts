/**
 * Tests of what the answers of a fallback do in the chat writers. Forms that hold one of
 * everything, each with a field of an API that racku doesn't know, show for requests, whole
 * answers, and streams of the three APIs where `{ raw }` goes, and that `{ replace }` is written,
 * or fails; the tests after them pin one rule each.
 *
 * @decision .agents/decisions/261128_012949-ai-api-formats.md#equivalents-and-fallbacks
 * @doc docs/guides/ai.md#equivalents-and-fallbacks
 * @doc docs/reference/ai.md#what-fails-without-a-fallback
 */
import { describe, expect, test } from "bun:test";
import {
  type ChatApi,
  type ChatCitation,
  type ChatMessage,
  type ChatPart,
  type ChatRequest,
  type ChatResponse,
  type ChatStreamEvent,
  type ChatUsage,
  type Fallback,
  type FallbackAnswer,
  type Unmapped,
  type VendorItem,
  writeChatRequest,
  writeChatResponse,
  writeChatStream,
} from "racku/ai";
import { RackError } from "../src/errors.ts";

const API = ["anthropic.messages", "openai.chat", "openai.responses"] as const;
const [ANTHROPIC, CHAT, RESPONSES] = API;
type Json = Record<string, unknown>;

// --- Writing ----------------------------------------------------------------------------------

const writeRequest = (api: ChatApi, form: ChatRequest, fallback?: Fallback): Json =>
  writeChatRequest(api, form, { fallback });
const writeAnswer = (api: ChatApi, form: ChatResponse, fallback?: Fallback): Json =>
  writeChatResponse(api, form, { fallback });

/** The data of the events with which a writer writes events of the form. */
function writeEvents(
  api: ChatApi,
  events: readonly ChatStreamEvent[],
  fallback?: Fallback,
): Json[] {
  const writer = writeChatStream(api, { fallback, includeUsage: true });
  return events
    .flatMap((event) => writer.push(event))
    .flatMap(({ data }) => (data === "[DONE]" ? [] : [JSON.parse(data) as Json]));
}

/** A fallback that answers one item, leaves out every other one, and notes what it is asked. */
const only =
  (path: string, answer: FallbackAnswer, asked: string[] = []): Fallback =>
  (item) => {
    asked.push(item.path);
    return item.path === path ? answer : "drop";
  };

/** The items that a write reports as failed, the code of another error, or `undefined` for none. */
function failed(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    if (!(error instanceof RackError)) throw error;
    return error.code === "AI_UNMAPPED" ? (error.data as Json).items : error.code;
  }
  return undefined;
}

/** What a writer wrote, without the ids and times that it made, which differ between two writes. */
const written = <T>(value: T): T =>
  JSON.parse(
    JSON.stringify(value)
      .replace(/\b(msg|fc|rs)_\w{24}/g, "$1")
      .replace(/"(created|created_at)":\d+,/g, ""),
  );

// --- Forms that hold one of everything ----------------------------------------------------------

/** A field of an API that racku doesn't know, whose name says what holds it. */
const x = (name: string) => ({ extensions: { "test.api": { [name]: 1 } } });
/** An item of that API. */
const vendor = (name: string): VendorItem => ({
  type: "vendor",
  api: "test.api",
  value: { [name]: 1 },
});
const text = (name: string, citations?: ChatCitation[]): ChatPart => ({
  type: "text",
  text: "t",
  ...(citations && { citations }),
  ...x(name),
});
const thought = (api: string, name: string): ChatPart => ({
  type: "reasoning",
  api,
  text: "r",
  summary: ["s"],
  signature: "s",
  encrypted: "e",
  ...x(name),
});
const empty = { type: "text" as const, text: "" };
const call = { type: "tool_call" as const, id: "c", name: "f", input: "{}" };
const result = (name: string, ...content: ChatPart[]) => ({
  type: "tool_result" as const,
  id: "c",
  content,
  ...x(name),
});
const message = (role: ChatMessage["role"], name: string, ...content: ChatPart[]): ChatMessage => ({
  role,
  content,
  ...x(name),
});
const bytes = { type: "data" as const, data: new Uint8Array([1]), mediaType: "audio/wav" };
/** A citation of a page, as Anthropic and OpenAI have one. */
const cited: ChatCitation = {
  type: "url",
  url: "https://a",
  citedText: "c",
  start: 0,
  end: 1,
  extensions: { "test.api": { citation: 1 }, "anthropic.messages": { encrypted_index: "e" } },
};
const page = { type: "url" as const, url: "https://u", mediaType: "image/png" };

const REQUEST: ChatRequest = {
  system: [text("prompt")],
  messages: [
    message("system", "leading message", text("leading text"), vendor("leading part")),
    message(
      "user",
      "user message",
      { ...result("result", text("result text"), vendor("result part")), error: true },
      text("text"),
      { type: "image", source: page, detail: "low", ...x("image") },
      { type: "audio", source: bytes, ...x("audio") },
      { type: "file", source: bytes, filename: "f", title: "t", ...x("file") },
      vendor("part"),
      { type: "file", source: page, ...x("linked file") },
    ),
    message("user", "message of results", result("lone result")),
    message(
      "assistant",
      "assistant message",
      thought(ANTHROPIC, "Anthropic's thought"),
      thought(CHAT, "Chat's thought"),
      thought(RESPONSES, "Responses' thought"),
      text("assistant text", [cited, vendor("vendor citation")]),
      { type: "refusal", text: "no", ...x("refusal") },
      { ...call, ...x("call") },
      { ...call, freeform: true, ...x("freeform call") },
      vendor("assistant part"),
    ),
    message("developer", "later message", text("later text")),
    vendor("vendor message"),
  ],
  tools: [
    { type: "function", name: "f", ...x("tool") },
    { type: "freeform", name: "g", ...x("freeform tool") },
    vendor("vendor tool"),
  ],
  toolChoice: { type: "auto", ...x("tool choice") },
  topK: 1,
  stop: ["E"],
  reasoning: { budgetTokens: 5, summary: "auto" },
  output: { format: { type: "json_schema", name: "n", schema: {} }, verbosity: "low" },
  ...x("request"),
};

const ANSWER: ChatResponse = {
  id: "r",
  created: 1,
  choices: [
    {
      content: [
        thought(ANTHROPIC, "Anthropic's thought"),
        thought(CHAT, "Chat's thought"),
        thought(RESPONSES, "Responses' thought"),
        text("text", [cited, vendor("vendor citation")]),
        { type: "refusal", text: "no", ...x("refusal") },
        { ...call, ...x("call") },
        vendor("part"),
      ],
      stopReason: "pause",
      stopSequence: "S",
      ...x("choice"),
    },
  ],
  usage: { inputTokens: 1, totalTokens: 1, reasoningTokens: 1, ...x("usage") },
  error: { message: "e" },
  ...x("answer"),
};

// The names of these fields begin with the paths of their events.
const EVENTS: ChatStreamEvent[] = [
  { type: "start", id: "r", created: 1, ...x("start") },
  { type: "part", index: 0, part: { ...empty, ...x("part[0] text") }, ...x("part[0]") },
  { type: "delta", index: 0, field: "text", text: "Hi", ...x("delta[0]") },
  { type: "citation", index: 0, citation: cited, ...x("citation[0]") },
  { type: "part_end", index: 0, ...x("part_end[0]") },
  { type: "part", index: 1, part: { ...call, input: "", ...x("part[1] call") }, ...x("part[1]") },
  { type: "delta", index: 1, field: "text", text: "odd", ...x("delta[1]") },
  { type: "part_end", index: 1 },
  { type: "part", index: 2, part: vendor("part[2]") },
  { type: "part_end", index: 2 },
  vendor("event"),
  { type: "finish", stopReason: "pause", stopSequence: "S", ...x("finish") },
  { type: "finish", choice: 1 },
  { type: "usage", usage: { inputTokens: 1, ...x("usage") }, ...x("usage event") },
  { type: "end", ...x("end") },
];
const START: ChatStreamEvent = { type: "start", id: "r", model: "m" };
const failure = { type: "server" as const, message: "m", code: "c", param: "p", ...x("error") };
const FAILURE: ChatStreamEvent[] = [START, { type: "error", error: failure, ...x("error event") }];

const FORMS = {
  "a request": REQUEST,
  "an answer": ANSWER,
  "a stream": EVENTS,
  "a stream that fails": FAILURE,
};
type What = keyof typeof FORMS;

/** Writes one of the forms above; `own` makes the fields of the unknown API those of the API. */
function writeForm(what: What, api: ChatApi, fallback: Fallback, own = false): unknown {
  let form: unknown = FORMS[what];
  if (own) {
    const renamed = JSON.stringify(form).replaceAll('"test.api":{', `"${api}":{`);
    // The citation has fields of Anthropic's already, which the others join.
    const joined = renamed.replaceAll(`},"${api}":{`, ",");
    form = JSON.parse(joined, (key, value) => (key === "data" ? bytes.data : value));
  }
  if (what === "a request") return writeRequest(api, form as ChatRequest, fallback);
  if (what === "an answer") return writeAnswer(api, form as ChatResponse, fallback);
  return writeEvents(api, form as ChatStreamEvent[], fallback);
}

/** What an unmapped item is called: the name that its form holds, or its path. */
function nameOf({ kind, path, value }: Unmapped): string {
  if (kind === "extension") return path.slice(path.lastIndexOf(".") + 1);
  if (kind !== "item") return path;
  const item = value as { extensions?: Record<string, Json>; value?: Json };
  return Object.keys(item.extensions?.["test.api"] ?? item.value ?? {})[0] ?? path;
}

/** The unmapped items of a form that an API's writer asks about, when each gets one answer. */
function unmapped(what: What, api: ChatApi, answer: FallbackAnswer = "drop"): Unmapped[] {
  const items: Unmapped[] = [];
  writeForm(what, api, (item) => {
    items.push(item);
    return answer;
  });
  return items;
}

/** What a path names in a form. */
function valueAt(form: unknown, path: string): unknown {
  const [, place = "", ...field] = /^(.*?)\.?(?:(extensions)\["(.+?)"\]\.(.*))?$/.exec(path) ?? [];
  const steps = [...place.split(/[.[\]]+/), ...field].filter(Boolean);
  return steps.reduce((value, step) => (value as Json)[step], form);
}

/** Where the marks of raw answers are: each mark, and the path of the object that holds it. */
function marks(value: unknown, at = ""): [string, string][] {
  if (typeof value !== "object" || value === null) return [];
  return Object.entries(value).flatMap(([key, inner]) => {
    if (key.startsWith("raw ")) return [[key.slice(4), at || "body"]];
    return marks(inner, Array.isArray(value) ? `${at}[${key}]` : at ? `${at}.${key}` : key);
  });
}

/**
 * Where `{ raw }` goes for everything without an equivalent, in Anthropic's body, Chat
 * Completions', and Responses': the path of the object that takes its fields, or, for an item, of
 * what stands in its place. A `-` says that the API has an equivalent, and a `*` that it takes the
 * thing as a bare value, so that fields of the API's own have no place.
 */
const PLACES: Record<What, string> = {
  "a request": `
    model                                         | body                                | body                      | body
    maxOutputTokens                               | body                                | -                         | -
    prompt                                        | system[0]                           | messages[0].content[0]    | body*
    leading text                                  | system[1]                           | messages[1].content[0]    | input[0].content[0]
    leading part                                  | system[2]                           | messages[1].content[1]    | input[0].content[1]
    leading message                               | body*                               | messages[1]               | input[0]
    result text                                   | messages[0].content[0].content[0]   | messages[2].content[0]    | input[1].output[0]
    result part                                   | messages[0].content[0].content[1]   | messages[2].content[1]    | input[1].output[1]
    messages[1].content[0].error                  | -                                   | messages[2]               | input[1]
    result                                        | messages[0].content[0]              | messages[2]               | input[1]
    text                                          | messages[0].content[1]              | messages[3].content[0]    | input[2].content[0]
    messages[1].content[2].source.mediaType       | messages[0].content[2]              | messages[3].content[1]    | input[2].content[1]
    messages[1].content[2].detail                 | messages[0].content[2]              | -                         | -
    image                                         | messages[0].content[2]              | messages[3].content[1]    | input[2].content[1]
    audio                                         | messages[0].content[3]              | messages[3].content[2]    | input[2].content[2]
    messages[1].content[4].filename               | messages[0].content[4]              | -                         | -
    messages[1].content[4].title                  | -                                   | messages[3].content[3]    | input[2].content[3]
    file                                          | messages[0].content[4]              | messages[3].content[3]    | input[2].content[3]
    part                                          | messages[0].content[5]              | messages[3].content[4]    | input[2].content[4]
    messages[1].content[6].source.mediaType       | messages[0].content[6]              | -                         | input[2].content[5]
    linked file                                   | messages[0].content[6]              | messages[3].content[5]    | input[2].content[5]
    user message                                  | messages[0]                         | messages[3]               | input[2]
    lone result                                   | messages[1].content[0]              | messages[4]               | input[3]
    message of results                            | messages[1]                         | body*                     | body*
    messages[3].content[0].summary                | messages[2].content[0]              | -                         | -
    messages[3].content[0].encrypted              | messages[2].content[0]              | -                         | -
    Anthropic's thought                           | messages[2].content[0]              | messages[5].content[0]    | input[4]
    messages[3].content[1].summary                | -                                   | messages[5]               | -
    messages[3].content[1].signature              | -                                   | messages[5]               | -
    messages[3].content[1].encrypted              | -                                   | messages[5]               | -
    Chat's thought                                | messages[2].content[1]              | messages[5]               | input[5]
    messages[3].content[2].signature              | -                                   | -                         | input[6]
    Responses' thought                            | messages[2].content[2]              | messages[5].content[1]    | input[6]
    messages[3].content[3].citations              | -                                   | messages[5].content[2]    | -
    messages[3].content[3].citations[0].citedText | -                                   | -                         | input[7].content[0].annotations[0]
    messages[3].content[3].citations[0].start     | messages[2].content[3].citations[0] | -                         | -
    messages[3].content[3].citations[0].end       | messages[2].content[3].citations[0] | -                         | -
    citation                                      | messages[2].content[3].citations[0] | -                         | input[7].content[0].annotations[0]
    encrypted_index                               | -                                   | -                         | input[7].content[0].annotations[0]
    vendor citation                               | messages[2].content[3].citations[1] | -                         | input[7].content[0].annotations[1]
    assistant text                                | messages[2].content[3]              | messages[5].content[2]    | input[7].content[0]
    refusal                                       | messages[2].content[4]              | messages[5]*              | input[7].content[1]
    call                                          | messages[2].content[5]              | messages[5].tool_calls[0] | input[8]
    freeform call                                 | messages[2].content[6]              | messages[5].tool_calls[1] | input[9]
    assistant part                                | messages[2].content[7]              | messages[5].content[3]    | input[10]
    assistant message                             | messages[2]                         | messages[5]               | body*
    later text                                    | messages[3].content[0]              | messages[6].content[0]    | input[11].content[0]
    later message                                 | messages[3]                         | messages[6]               | input[11]
    vendor message                                | messages[4]                         | messages[7]               | input[12]
    topK                                          | body                                | body                      | body
    stop                                          | -                                   | -                         | body
    tool                                          | tools[0]                            | tools[0]                  | tools[0]
    freeform tool                                 | tools[1]                            | tools[1]                  | tools[1]
    vendor tool                                   | tools[2]                            | tools[2]                  | tools[2]
    tool choice                                   | tool_choice                         | body*                     | body*
    reasoning.budgetTokens                        | -                                   | body                      | body
    reasoning.summary                             | body                                | body                      | -
    output.format.name                            | body                                | -                         | -
    output.verbosity                              | body                                | -                         | -
    request                                       | body                                | body                      | body
  `,
  "an answer": `
    model                                        | body                    | body                             | body
    created                                      | body                    | -                                | -
    choices[0].content[0].summary                | content[0]              | -                                | -
    choices[0].content[0].encrypted              | content[0]              | -                                | -
    Anthropic's thought                          | content[0]              | choices[0].message.content[0]    | output[0]
    choices[0].content[1].summary                | -                       | choices[0].message               | -
    choices[0].content[1].signature              | -                       | choices[0].message               | -
    choices[0].content[1].encrypted              | -                       | choices[0].message               | -
    Chat's thought                               | content[1]              | choices[0].message               | output[1]
    choices[0].content[2].signature              | -                       | -                                | output[2]
    Responses' thought                           | content[2]              | choices[0].message.content[1]    | output[2]
    choices[0].content[3].citations              | -                       | choices[0].message.content[2]    | -
    choices[0].content[3].citations[0].citedText | -                       | -                                | output[3].content[0].annotations[0]
    choices[0].content[3].citations[0].start     | content[3].citations[0] | -                                | -
    choices[0].content[3].citations[0].end       | content[3].citations[0] | -                                | -
    citation                                     | content[3].citations[0] | -                                | output[3].content[0].annotations[0]
    encrypted_index                              | -                       | -                                | output[3].content[0].annotations[0]
    vendor citation                              | content[3].citations[1] | -                                | output[3].content[0].annotations[1]
    text                                         | content[3]              | choices[0].message.content[2]    | output[3].content[0]
    refusal                                      | content[4]              | choices[0].message*              | output[3].content[1]
    call                                         | content[5]              | choices[0].message.tool_calls[0] | output[4]
    part                                         | content[6]              | choices[0].message.content[3]    | output[5]
    error                                        | body                    | body                             | -
    usage.totalTokens                            | usage                   | -                                | -
    usage.reasoningTokens                        | usage                   | -                                | -
    usage                                        | usage                   | usage                            | usage
    choices[0].stopReason                        | -                       | choices[0]                       | body
    choices[0].stopSequence                      | -                       | choices[0]                       | body
    choice                                       | body                    | choices[0]                       | body
    answer                                       | body                    | body                             | body
  `,
  "a stream": `
    start.model           | [0].message        | [0]                                 | [0].response
    start.created         | [0].message        | -                                   | -
    start                 | [0].message        | [0]                                 | [0].response
    part[0] text          | [1].content_block  | [1].choices[0].delta*               | [3].part
    part[0]               | [1]                | [1]                                 | [3]
    delta[0]              | [2]                | [2]                                 | [4]
    citation[0].citedText | -                  | -                                   | [5].annotation
    citation[0].start     | [3].delta.citation | -                                   | -
    citation[0].end       | [3].delta.citation | -                                   | -
    citation              | [3].delta.citation | [3].choices[0].delta.annotations[0] | [5].annotation
    encrypted_index       | -                  | -                                   | [5].annotation
    citation[0]           | [3]                | [3]                                 | [5]
    part_end[0]           | [4]                | [4]                                 | [7]
    part[1] call          | [5].content_block  | [5].choices[0].delta.tool_calls[0]  | [9].item
    part[1]               | [5]                | [5]                                 | [9]
    delta[1]              | [6]                | [6]                                 | [10]
    part[2]               | [8].content_block  | [7].choices[0].delta.content[0]     | [13].item
    event                 | [10]               | [8]                                 | [15]
    finish.stopReason     | -                  | [9].choices[0]                      | [17].response
    finish.stopSequence   | -                  | [9].choices[0]                      | [17].response
    finish                | [12].delta         | [9]                                 | [17].response
    choices[1]            | [11]               | -                                   | [16]
    usage                 | [12].usage         | [12].usage                          | [17].response.usage
    usage event           | [12]               | [12]                                | [17].response
    end                   | [13]               | [12]                                | [17].response
  `,
  "a stream that fails": `
    error.code  | [1] | -   | -
    error.param | [1] | -   | -
    error       | [1] | [1] | [2]
    error event | [1] | [1] | [2]
  `,
};

/** The places of a table for one API, each with the name of what goes there. */
function placesOf(what: What, api: ChatApi): [string, string][] {
  const rows = PLACES[what].trim().split("\n");
  const cells = rows.map((row) => row.split("|").map((cell) => cell.trim()));
  const places = cells.map(([name = "", ...row]) => [name, row[API.indexOf(api)] ?? "-"] as const);
  return places.flatMap(([name, place]) => (place === "-" ? [] : [[name, place]]));
}

const drop: Fallback = () => "drop";

describe.each(API)("the answers of a fallback for %s", (api) => {
  const forms = Object.keys(FORMS) as What[];

  test.each(forms)("each { raw } reaches its place in %s", (what) => {
    const asked: string[] = [];
    const out = writeForm(what, api, (item) => {
      asked.push(nameOf(item));
      return { raw: { [`raw ${nameOf(item)}`]: 1 } };
    });
    // The snapshots of Responses repeat what an event before them gave, so the first place counts.
    const found = Object.fromEntries(marks(out).reverse());
    const places = placesOf(what, api).map(([name, place]) => [name, place.replace("*", "")]);
    expect(Object.fromEntries(asked.map((name) => [name, found[name] ?? "lost"]))).toEqual(
      Object.fromEntries(places),
    );
  });

  test.each(forms)("a replacement of the API's own is written as a { raw } in %s", (what) => {
    const value = { type: "own" };
    const writeItems = (answer: FallbackAnswer): unknown =>
      written(writeForm(what, api, ({ kind }) => (kind === "item" ? answer : "drop")));
    expect(writeItems({ replace: { type: "vendor", api, value } })).toEqual(
      writeItems({ raw: value }),
    );
  });

  test.each(forms)("a replacement without an equivalent fails in its place in %s", (what) => {
    for (const { kind, path, value } of unmapped(what, api)) {
      if (kind !== "item" && kind !== "field") continue;
      const replace = kind === "item" ? vendor("nothing") : value;
      expect(failed(() => writeForm(what, api, only(path, { replace })))).toEqual([{ kind, path }]);
    }
  });

  test.each(forms)("an answer that doesn't fit fails with AI_INVALID in %s", (what) => {
    // An item takes any vendor JSON, and an extension field has no value of the form.
    const all = [{ raw: "text" }, { replace: [] }];
    const misfits = { item: all.slice(1), field: all.slice(0, 1), required: all, extension: all };
    for (const { kind, path } of unmapped(what, api))
      for (const answer of misfits[kind]) {
        const code = failed(() => writeForm(what, api, only(path, answer)));
        expect([path, code]).toEqual([path, "AI_INVALID"]);
      }
  });

  test.each(forms)("the API's own fields are written in %s, except for bare values", (what) => {
    const item: FallbackAnswer = { raw: { type: "given" } };
    const give: Fallback = ({ kind }) => (kind === "item" ? item : "drop");
    const out = JSON.stringify(writeForm(what, api, give, true));
    const fields = unmapped(what, api, item).filter(({ path }) => path.includes('"test.api"'));
    const lost = fields.map(nameOf).filter((name) => !out.includes(`"${name}":1`));
    const bare = placesOf(what, api).filter(([, place]) => place.endsWith("*"));
    expect(lost).toEqual(bare.map(([name]) => name));
  });
});

// --- One rule each ------------------------------------------------------------------------------

/** A request that lacks nothing that an API requires, and the name of its limit in each. */
const BARE: ChatRequest = { model: "m", maxOutputTokens: 1, messages: [] };
const LIMIT = {
  "anthropic.messages": "max_tokens",
  "openai.chat": "max_completion_tokens",
  "openai.responses": "max_output_tokens",
} as const;
/** An answer with some parts, and a stream with one, between whose ends other events come. */
const answerOf = (...content: ChatPart[]): ChatResponse => ({
  id: "r",
  model: "m",
  choices: [{ content }],
});
const streamOf = (part: ChatPart, events: ChatStreamEvent[] = [], end = {}): ChatStreamEvent[] => [
  START,
  { type: "part", index: 0, part },
  ...events,
  { type: "part_end", index: 0, ...end },
  { type: "end" },
];
const delta = (
  field: "text" | "input" | "summary" | "signature",
  text: string,
): ChatStreamEvent => ({ type: "delta", index: 0, field, text });

describe("a replacement", () => {
  test.each(API)("gives %s the model and the limit that the form lacks", (api) => {
    const give: Fallback = ({ path }) => ({ replace: path === "maxOutputTokens" ? 64 : "given" });
    const body = writeRequest(api, { messages: [] }, give);
    expect(body.model).toBe("given");
    expect(body[LIMIT[api]]).toBe(api === ANTHROPIC ? 64 : undefined);
    expect(writeAnswer(api, { choices: [{ content: [] }] }, give).model).toBe("given");
    // Chat Completions' chunks, and the snapshots of Responses, each name the model.
    const events: ChatStreamEvent[] = [{ type: "start" }, { type: "finish" }, { type: "end" }];
    const models = JSON.stringify(writeEvents(api, events, give)).match(/"model":"\w*"/g);
    expect(new Set(models)).toEqual(new Set(['"model":"given"']));
  });

  test.each([CHAT, RESPONSES])("gives %s another stop reason, one of the form", (api) => {
    const answer = { ...answerOf(), choices: [{ content: [], stopReason: "pause" as const }] };
    const finish: ChatStreamEvent = { type: "finish", stopReason: "pause" };
    const events: ChatStreamEvent[] = [START, finish, { type: "end" }];
    const cut = {
      "openai.chat": { choices: [{ finish_reason: "length" }] },
      "openai.responses": { incomplete_details: { reason: "max_output_tokens" } },
    }[api];
    const give = (replace: string) => (): FallbackAnswer => ({ replace });
    expect(writeAnswer(api, answer, give("max_tokens"))).toMatchObject(cut);
    const last = writeEvents(api, events, give("max_tokens")).at(-1);
    expect(last?.response ?? last).toMatchObject(cut);
    expect(failed(() => writeAnswer(api, answer, give("odd")))).toBe("AI_INVALID");
    expect(failed(() => writeEvents(api, events, give("odd")))).toBe("AI_INVALID");
  });

  test("gives Anthropic another output format, one of the form", () => {
    const form: ChatRequest = { ...BARE, output: { format: { type: "json" } } };
    const write = (replace: unknown): Json => writeRequest(ANTHROPIC, form, () => ({ replace }));
    const format = { type: "json_schema", schema: { type: "object" } };
    expect(write(format).output_config).toEqual({ format });
    expect(failed(() => write({ type: "odd" }))).toBe("AI_INVALID");
  });

  test.each([
    [CHAT, "topK", { topK: 1 }],
    [RESPONSES, "topK", { topK: 1 }],
    [ANTHROPIC, "output.verbosity", { output: { verbosity: "low" } }],
  ] as const)("fails as unmapped in %s for %s, which it has no field for", (api, path, fields) => {
    for (const replace of [5, "high", "odd"]) {
      const write = () => writeRequest(api, { ...BARE, ...fields }, () => ({ replace }));
      expect(failed(write)).toEqual([{ kind: "field", path }]);
    }
  });

  test("of an effort, or of whether the model reasons, has to agree with the other", () => {
    const write = (api: ChatApi, effort: "none" | "high", replace: unknown): Json =>
      writeRequest(api, { ...BARE, reasoning: { enabled: true, effort } }, () => ({ replace }));
    expect(write(ANTHROPIC, "none", "high").output_config).toEqual({ effort: "high" });
    const effort = [{ kind: "field", path: "reasoning.effort" }];
    expect(failed(() => write(ANTHROPIC, "none", "none"))).toEqual(effort);
    expect(failed(() => write(ANTHROPIC, "none", "odd"))).toBe("AI_INVALID");
    const enabled = [{ kind: "field", path: "reasoning.enabled" }];
    for (const api of [CHAT, RESPONSES]) {
      expect(write(api, "none", false)).toEqual(
        writeRequest(api, { ...BARE, reasoning: { effort: "none" } }),
      );
      expect(failed(() => write(api, "none", true))).toEqual(enabled);
      expect(failed(() => write(api, "none", "odd"))).toBe("AI_INVALID");
    }
  });

  test.each(API)("is written as if a request to %s had held it, without a question", (api) => {
    const given: Record<string, unknown> = {
      "messages[0].content[1]": text("given text"),
      "messages[1].content[5]": { type: "image", source: { type: "url", url: "https://given" } },
      "messages[3].content[7]": text("given text", [cited, vendor("given citation")]),
      "messages[5]": message("assistant", "given message", text("given text")),
      "tools[2]": { type: "function", name: "given", ...x("given tool") },
    };
    const held = structuredClone(REQUEST);
    for (const path of Object.keys(given)) {
      const [, list = "", index] = /(.*)\[(\d+)\]$/.exec(path) ?? [];
      (valueAt(held, list) as unknown[])[Number(index)] = given[path];
    }
    const asked: string[] = [];
    const body = writeRequest(api, REQUEST, ({ path }) => {
      asked.push(path);
      return path in given ? { replace: given[path] } : "drop";
    });
    expect(body).toEqual(writeRequest(api, held, drop));
    // Nothing is asked about but what is asked when each item is left out.
    expect(asked).toEqual(unmapped("a request", api).map(({ path }) => path));
  });

  test.each(API)("fails with what it holds that %s has no equivalent for", (api) => {
    const replace = message("user", "given", text("given"), vendor("part"));
    const form = { ...BARE, messages: [vendor("message")] };
    expect(failed(() => writeRequest(api, form, () => ({ replace })))).toEqual([
      { kind: "item", path: "messages[0].content[1]" },
    ]);
  });

  test("of a leading system message is part of Anthropic's prompt", () => {
    const form = { ...BARE, messages: [vendor("message"), message("user", "user", text("t"))] };
    const give = only("messages[0]", { replace: message("system", "given", text("given")) });
    const body = writeRequest(ANTHROPIC, form, give);
    expect(body).toMatchObject({ system: "t", messages: [{ role: "user" }] });
  });

  test.each(API)("in an answer of %s joins the texts beside it", (api) => {
    const beside: ChatPart = { type: "text", text: "beside" };
    const asked: string[] = [];
    const write = (part: ChatPart, fallback: Fallback): Json =>
      written(writeAnswer(api, answerOf(beside, part, beside), fallback));
    const replace = text("given", [cited]);
    const given = write(vendor("part"), only("choices[0].content[1]", { replace }, asked));
    expect(given).toEqual(write(replace, drop));
    expect(asked).toEqual(["choices[0].content[1]"]);
    // A part that is left out ends the message before it.
    if (api === RESPONSES) expect(write(vendor("part"), drop).output).toHaveLength(2);
  });

  test.each(API)("in a stream of %s comes whole, without the other part's own events", (api) => {
    const other: ChatPart = { type: "reasoning", api: "test.api" };
    const citation: ChatStreamEvent = { type: "citation", index: 0, citation: cited };
    const end = { part: { ...other, encrypted: "hidden" } };
    const events = streamOf(other, [delta("text", "hidden"), citation], end);
    const words: ChatPart = { type: "text", text: "given", citations: [cited] };
    const input = '{"a":1}';
    const own = { type: "reasoning" as const, api };
    const thought: ChatPart = { ...own, summary: ["s"], text: "r", signature: "s", encrypted: "e" };
    const held: [ChatPart, ...Parameters<typeof streamOf>][] = [
      [words, empty, [delta("text", "given"), citation]],
      [{ ...call, input }, { ...call, input: "" }, [delta("input", input)]],
      api === CHAT
        ? [thought, thought]
        : [
            thought,
            { ...own, summary: [] },
            [delta("summary", "s"), delta("text", "r"), delta("signature", "s")],
            { part: thought },
          ],
    ];
    for (const [replace, ...stream] of held) {
      const asked: string[] = [];
      const given = writeEvents(api, events, only("part[0]", { replace }, asked));
      expect(written(given)).toEqual(written(writeEvents(api, streamOf(...stream), drop)));
      expect(asked).toEqual(["part[0]"]);
    }
  });

  test("of a call that Anthropic can't take fails in its stream", () => {
    for (const fields of [{ input: "[]" }, { freeform: true }]) {
      const give: Fallback = () => ({ replace: { ...call, ...fields } });
      const items = failed(() => writeEvents(ANTHROPIC, streamOf(vendor("part")), give));
      expect(items).toEqual([{ kind: "item", path: "part[0]" }]);
    }
  });

  test.each([
    [
      CHAT,
      { type: "custom", custom: { name: "g" } },
      { type: "function", function: { name: "g" } },
    ],
    [RESPONSES, { type: "custom", name: "g" }, { type: "function", name: "g" }],
  ] as const)("of a tool says how %s names the one to call", (api, custom, fn) => {
    const toolChoice = { type: "tool" as const, name: "g" };
    const form: ChatRequest = { ...BARE, tools: [vendor("tool")], toolChoice };
    const choice = (answer: FallbackAnswer): unknown =>
      writeRequest(api, form, () => answer).tool_choice;
    expect(choice({ replace: { type: "freeform", name: "g" } })).toEqual(custom);
    expect(choice({ raw: custom })).toEqual(custom);
    expect(choice({ replace: { type: "function", name: "g" } })).toEqual(fn);
  });
});

describe("a { raw }", () => {
  test.each(API)("of a field replaces what the writer of %s maps", (api) => {
    const limit = { [LIMIT[api]]: 5 };
    expect(writeRequest(api, { ...BARE, topK: 1 }, () => ({ raw: limit }))).toMatchObject(limit);
    const give: Fallback = () => ({ raw: { id: "given", model: "m" } });
    expect(writeAnswer(api, { id: "r", choices: [] }, give).id).toBe("given");
    const start = JSON.stringify(writeEvents(api, [{ type: "start", id: "r" }], give));
    expect(start).toContain('"id":"given"');
    expect(start).not.toContain('"id":"r"');
    // The last chunk of Chat Completions has a list of choices too, an empty one.
    const raw = { choices: [{ index: 1 }] };
    const end = writeEvents(api, [START, { type: "end", ...x("end") }], () => ({ raw })).at(-1);
    expect(end?.response ?? end).toMatchObject(raw);
  });

  test.each(API)("changes an assistant message of %s with one text", (api) => {
    const write = (part: ChatPart, raw: Json): string => {
      const messages: ChatMessage[] = [{ role: "assistant", content: [part] }];
      return JSON.stringify(writeRequest(api, { ...BARE, messages }, () => ({ raw })));
    };
    expect(write(text("text"), { text: "given" })).toContain('"given"');
    // An item that has the type of a text, but none, isn't taken for a string.
    expect(write(vendor("part"), { type: "text", given: 1 })).toContain('"given":1');
  });

  test("of a field of a model's reasoning stays to the end of a stream of Responses", () => {
    const give: Fallback = () => ({ raw: { encrypted_content: "given" } });
    const events = writeEvents(RESPONSES, streamOf(thought(RESPONSES, "field")), give);
    expect(events.at(-1)?.response).toMatchObject({ output: [{ encrypted_content: "given" }] });
  });

  test("of a text goes into the message of Chat Completions that holds it in a string", () => {
    const extensions = { "test.api": { text: 1 }, "openai.chat": { own: 1 } };
    const form = answerOf({ type: "text", text: "t", extensions });
    const [choice] = writeAnswer(CHAT, form, () => ({ raw: { given: 1 } })).choices as Json[];
    expect(choice?.message).toEqual({ role: "assistant", content: "t", refusal: null, given: 1 });
  });

  test("of the text that a citation cites goes into its annotation in Chat Completions", () => {
    const text: ChatPart = { type: "text", text: "t", citations: [{ ...cited, extensions: {} }] };
    const give = only("choices[0].content[0].citations[0].citedText", { raw: { given: 1 } });
    const [choice] = writeAnswer(CHAT, answerOf(text), give).choices as Json[];
    expect(choice?.message).toMatchObject({ annotations: [{ type: "url_citation", given: 1 }] });
  });

  test("of a part of Responses' instructions is a string", () => {
    const form: ChatRequest = { ...BARE, system: [text("text"), vendor("part")] };
    const write = (raw: unknown): Json => writeRequest(RESPONSES, form, only("system[1]", { raw }));
    expect(write("given").instructions).toBe("t\n\ngiven");
    expect(failed(() => write({ type: "input_text", text: "given" }))).toEqual([
      { kind: "item", path: "system[1]" },
    ]);
  });

  test("stays as it was, whatever the writer adds to the item that it stands for", () => {
    const item = Object.freeze({ type: "message", role: "assistant", content: [] });
    const answer = writeAnswer(RESPONSES, answerOf(vendor("part")), () => ({ raw: item }));
    expect(answer.output).toMatchObject([{ ...item, status: "completed" }]);
    const chunk = Object.freeze({ type: "given" });
    const more = { choices: [{ delta: { content: [{ more: 1 }] } }] };
    const give: Fallback = ({ kind }) => ({ raw: kind === "item" ? chunk : more });
    const part: ChatStreamEvent = { type: "part", index: 0, part: vendor("part"), ...x("event") };
    expect(writeEvents(CHAT, [START, part], give)[1]).toMatchObject(more);
  });
});

test.each([ANTHROPIC, RESPONSES])("a second choice has no place in an answer of %s", (api) => {
  const second = [{ kind: "item", path: "choices[1]" }];
  const answer = { ...answerOf(), choices: [{ content: [] }, { content: [text("second")] }] };
  const write = (answered: FallbackAnswer): unknown =>
    written(writeAnswer(api, answer, () => answered));
  for (const answered of [undefined, { raw: {} }, { replace: { content: [] } }] as const)
    expect(failed(() => write(answered))).toEqual(second);
  expect(write("drop")).toEqual(written(writeAnswer(api, answerOf())));
  // Other events can stand for those of a stream, which fail by default too.
  expect(failed(() => writeEvents(api, [START, { type: "finish", choice: 1 }]))).toEqual(second);
});

test("Anthropic's blocks of a model's reasoning have no place for its other fields", () => {
  const held = { type: "reasoning" as const, api: ANTHROPIC, summary: ["s"], encrypted: "e" };
  const give: Fallback = ({ path }) => ({ raw: { [path]: 1 } });
  const redacted = { type: "redacted_thinking", data: "e" };
  const at = "choices[0].content[0]";
  expect(writeAnswer(ANTHROPIC, answerOf({ ...held, signature: "s" }), give).content).toEqual([
    { ...redacted, [`${at}.summary`]: 1, [`${at}.signature`]: 1 },
  ]);
  const begun = (part: ChatPart) => writeEvents(ANTHROPIC, streamOf(part), give)[1]?.content_block;
  expect(begun(held)).toEqual({ ...redacted, "part[0].summary": 1 });
  const thinking = { type: "thinking", thinking: "", signature: "" };
  const both = { "part[0].summary": 1, "part[0].encrypted": 1 };
  expect(begun({ ...held, text: "" })).toEqual({ ...thinking, ...both });
});

describe("what a request says about a model's reasoning", () => {
  const cases: [ChatApi, ChatRequest["reasoning"], string[], Json][] = [
    [
      ANTHROPIC,
      { enabled: false, budgetTokens: 5, summary: "auto", effort: "high" },
      ["budgetTokens", "summary"],
      { thinking: { type: "disabled" }, output_config: { effort: "high" } },
    ],
    [ANTHROPIC, { effort: "none" }, [], { thinking: { type: "disabled" } }],
    [ANTHROPIC, { enabled: true, effort: "none" }, ["effort"], { thinking: { type: "adaptive" } }],
    [CHAT, { enabled: true, effort: "none" }, ["enabled"], { reasoning_effort: "none" }],
    [CHAT, { enabled: false, effort: "high" }, ["enabled"], { reasoning_effort: "high" }],
    [CHAT, { enabled: true, effort: "high" }, [], { reasoning_effort: "high" }],
    [RESPONSES, { enabled: true, effort: "none" }, ["enabled"], { reasoning: { effort: "none" } }],
    [RESPONSES, { enabled: false }, [], { reasoning: { effort: "none" } }],
  ];
  test.each(cases)("is written for %s from %j, without %j", (api, reasoning, fields, own) => {
    const asked: string[] = [];
    const body = writeRequest(api, { ...BARE, reasoning }, ({ path, otherwise }) => {
      asked.push(`${path} ${otherwise}`);
      return undefined;
    });
    expect(body).toEqual({ ...writeRequest(api, BARE), ...own });
    expect(asked).toEqual(fields.map((field) => `reasoning.${field} drop`));
  });
});

describe("without a fallback", () => {
  test("another API's field that is null, or background: false, is left out", () => {
    const write = (fields: Json): Json =>
      writeRequest(ANTHROPIC, { ...BARE, extensions: { "openai.responses": fields } });
    expect(write({ background: false, prompt: null })).toEqual(writeRequest(ANTHROPIC, BARE));
    expect(failed(() => write({ background: true, prompt: false }))).toEqual([
      { kind: "extension", path: 'extensions["openai.responses"].background' },
      { kind: "extension", path: 'extensions["openai.responses"].prompt' },
    ]);
  });

  test.each(API)("a field that clients rely on fails wherever an answer of %s holds it", (api) => {
    const [from, field] = api === ANTHROPIC ? [RESPONSES, "background"] : [ANTHROPIC, "container"];
    const held = { extensions: { [from]: { [field]: true } } };
    const part = { ...empty, ...held };
    const events: ChatStreamEvent[] = [
      START,
      { type: "part", index: 0, part: empty },
      { type: "delta", index: 0, field: "text", text: "Hi" },
      { type: "citation", index: 0, citation: { type: "vendor", api, value: { type: "own" } } },
      { type: "part_end", index: 0 },
      { type: "finish", stopReason: "end" },
      { type: "usage", usage: { inputTokens: 1 } },
      { type: "end" },
    ];
    const answer = (choice: ChatResponse["choices"][number], more = {}) =>
      writeAnswer(api, { model: "m", choices: [choice], ...more });
    const writes: [string, () => unknown][] = [
      ["", () => answer({ content: [] }, held)],
      ["choices[0]", () => answer({ content: [], ...held })],
      ["choices[0].content[0]", () => answer({ content: [part] })],
      ["part[0]", () => writeEvents(api, events.with(1, { type: "part", index: 0, part }))],
      ...events.map((event, i): [string, () => unknown] => [
        "index" in event ? `${event.type}[${event.index}]` : event.type,
        () => writeEvents(api, events.with(i, { ...event, ...held } as ChatStreamEvent)),
      ]),
    ];
    for (const [at, write] of writes) {
      const path = `${at}${at && "."}extensions["${from}"].${field}`;
      expect([at, failed(write)]).toEqual([at, [{ kind: "extension", path }]]);
    }
  });

  test("a request to Responses needs a model, unless its own fields name a stored prompt", () => {
    const form: ChatRequest = { messages: [] };
    expect(failed(() => writeRequest(RESPONSES, form))).toEqual([
      { kind: "required", path: "model" },
    ]);
    const prompt = { id: "p" };
    const named = { ...form, extensions: { "openai.responses": { prompt } } };
    expect(writeRequest(RESPONSES, named)).toEqual({ prompt });
  });

  test.each(API)("no field of an error fails a stream of %s, and its own come once", (api) => {
    const foreign = { "anthropic.messages": { container: "c" }, "openai.chat": { audio: {} } };
    const extensions = { ...foreign, [api]: { own: 1 } };
    const error = { type: "server" as const, message: "m", extensions };
    const events = writeEvents(api, [START, { type: "error", error, extensions: foreign }]);
    expect(JSON.stringify(events).match(/"own":1/g)).toHaveLength(1);
  });

  test.each([
    [CHAT, RESPONSES],
    [RESPONSES, CHAT],
  ])("a stream of %s takes the fields of its start that %s shares", (api, other) => {
    const extensions = { [other]: { service_tier: "flex", unknown: 1 } };
    const [first] = writeEvents(api, [{ type: "start", model: "m", extensions }]);
    expect(first?.response ?? first).toMatchObject({ service_tier: "flex" });
    expect(JSON.stringify(first)).not.toContain("unknown");
  });
});

describe("the path of an unmapped item", () => {
  test.each(API)("names it in the form of a request to %s, and of an answer", (api) => {
    for (const { path, value } of unmapped("a request", api))
      expect([path, valueAt(REQUEST, path)]).toEqual([path, value]);
    for (const { path, value } of unmapped("an answer", api))
      expect([path, valueAt(ANSWER, path)]).toEqual([path, value]);
  });

  test.each(API)("begins with the event in a stream of %s", (api) => {
    for (const what of ["a stream", "a stream that fails"] as const) {
      const items = unmapped(what, api, { raw: {} });
      for (const item of items.filter(({ path }) => !path.endsWith("encrypted_index")))
        expect(item.path).toStartWith(nameOf(item).split(" ")[0] as string);
    }
  });

  test("comes in the order of the output, so that Anthropic's prompt is asked about first", () => {
    const paths = unmapped("a request", ANTHROPIC).map(({ path }) => path.split(".")[0]);
    const first = ["model", "maxOutputTokens", "system[0]", "messages[0]"];
    expect([...new Set(paths)].slice(0, 4)).toEqual(first);
  });
});

test.each(API)("the reports of usage of a stream of %s add up, and so do their fields", (api) => {
  const count = api === CHAT ? "completion_tokens" : "output_tokens";
  const report = (usage: ChatUsage, own: Json, name: string): ChatStreamEvent => ({
    type: "usage",
    usage: { ...usage, extensions: { [api]: own } },
    ...x(name),
  });
  // A count that was null can come later.
  const first = report({ inputTokens: 1 }, { early: 1, [count]: null }, "first");
  const second = report({ outputTokens: 2 }, { late: 2 }, "second");
  const give: Fallback = (item) => ({ raw: { [nameOf(item)]: 1 } });
  const events = writeEvents(api, [START, first, second, { type: "end" }], give);
  const last = events.at(api === ANTHROPIC ? -2 : -1);
  const usage = { early: 1, late: 2, [count]: 2 };
  expect(last?.response ?? last).toMatchObject({ first: 1, second: 1, usage });
});

test("the usage that a stream of Chat Completions doesn't report isn't asked about", () => {
  const asked: string[] = [];
  const writer = writeChatStream(CHAT, { fallback: only("", "drop", asked) });
  const usage = { inputTokens: 1, ...x("usage") };
  for (const event of [START, { type: "usage", usage, ...x("event") }, { type: "end" }] as const)
    writer.push(event);
  expect(asked).toEqual([]);
});
