/**
 * Tests of endpoints: the version prefixes that the descriptions of requests carry, chatHttp, and
 * the URLs that toRequest makes from an endpoint, with or without the prefix, or directly; the
 * URLs and endpoints it refuses; and the tables of the reference and the guide.
 *
 * @decision .agents/decisions/261203_194801-ai-endpoints.md#tests
 */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import {
  type AiEndpoint,
  AiEndpointSchema,
  type AiHttpRequest,
  type ChatApi,
  type ChatRequest,
  cancelGeneration,
  chatHttp,
  type DecisionApi,
  fromRequest,
  type GenerationApi,
  pollGeneration,
  readDecisionRequest,
  readGenerationRequest,
  readGenerationTask,
  toRequest,
  writeChatRequest,
  writeDecisionRequest,
  writeGenerationRequest,
} from "racku/ai";
import * as v from "valibot";
import { RackError } from "../src/errors.ts";
import * as D from "./fixtures/ai/decision.ts";
import * as G from "./fixtures/ai/generation/google.ts";
import * as M from "./fixtures/ai/generation/minimax-luma-alibaba.ts";
import * as O from "./fixtures/ai/generation/openai-images.ts";
import * as R from "./fixtures/ai/generation/runway-kling.ts";
import * as S from "./fixtures/ai/generation/stability-bfl.ts";
import * as X from "./fixtures/ai/generation/xai-ark.ts";
import { ROOT } from "./fixtures/app.ts";

function failure(run: () => unknown): RackError {
  try {
    run();
  } catch (error) {
    if (error instanceof RackError) return error;
    throw error;
  }
  throw new Error("it didn't fail");
}

const read = (path: string) => Bun.file(join(ROOT, path)).text();

/** The rows of the table in `markdown` whose header is `header`, each as its cells. */
function rows(markdown: string, header: string): string[][] {
  const lines = markdown.split("\n");
  const start = lines.indexOf(header);
  if (start === -1) throw new Error(`no table with the header ${header}`);
  const result: string[][] = [];
  for (const line of lines.slice(start + 2)) {
    if (!line.startsWith("|")) break;
    result.push(
      line
        .slice(1, -1)
        .split(" | ")
        .map((cell) => cell.trim()),
    );
  }
  return result;
}

/** The text of each code span in a cell. */
const spans = (cell: string) => [...cell.matchAll(/`([^`]+)`/g)].map((match) => match[1] ?? "");

/** An endpoint as a cell writes it: a URL, a quoted URL, or an object literal. */
function endpointOf(cell: string): string | AiEndpoint {
  const code = spans(cell)[0] ?? "";
  if (code.startsWith("{")) {
    return JSON.parse(code.replace(/([{,]\s*)(\w+):/g, '$1"$2":')) as AiEndpoint;
  }
  return code.startsWith('"') ? (JSON.parse(code) as string) : code;
}

const chat: ChatRequest = {
  model: "m",
  maxOutputTokens: 16,
  messages: [{ role: "user", content: [{ type: "text", text: "Hello" }] }],
};
const chatRequest = (api: ChatApi) => chatHttp(api, writeChatRequest(api, chat));
/** The chat API whose path a URL ends with. */
const chatApiOf = (url: string): ChatApi =>
  url.endsWith("/messages")
    ? "anthropic.messages"
    : url.endsWith("/responses")
      ? "openai.responses"
      : "openai.chat";

/** A request of each generation API, as the vendor documents it. */
const GENERATION: Record<GenerationApi, AiHttpRequest> = {
  "openai.images": O.generation,
  "google.images": G.textToImage,
  "stability.images": S.core,
  "bfl.flux": S.flux2,
  "xai.images": X.xaiGeneration,
  "ark.images": X.seedreamTier,
  "google.veo": G.textToVideo,
  "runway.videos": R.runwayTextToVideo,
  "kling.videos": R.klingTextToVideo,
  "minimax.videos": M.minimaxText,
  "luma.generations": M.lumaVideo,
  "ark.videos": X.seedanceFirstFrame,
  "alibaba.videos": M.wanText,
  "xai.videos": X.xaiVideoGeneration,
};

/** A request of each decision API, as the vendor documents it. */
const DECISION: Record<DecisionApi, AiHttpRequest> = {
  "typesafe.systemone": D.typesafeNoul,
  "openai.decisions": D.openaiPredicate,
  "openrouter.decisions": D.openrouterRequest,
  "perplexity.decisions": D.perplexityRequest,
  "cloudflare.clef": D.clefRequest,
};

/** A description without its prefix, as `fromRequest` gives one. */
function bare(http: AiHttpRequest): AiHttpRequest {
  const { prefix: _, ...rest } = http;
  return rest;
}

/** The prefix that an API's writer gives its requests. */
function prefixOf(api: string): string | undefined {
  if (api in GENERATION) {
    const generation = api as GenerationApi;
    const fixture = GENERATION[generation];
    const form = readGenerationRequest(generation, bare(fixture));
    expect(readGenerationRequest(generation, fixture)).toEqual(form);
    return writeGenerationRequest(generation, form).prefix;
  }
  if (api in DECISION) {
    const decision = api as DecisionApi;
    const fixture = DECISION[decision];
    const form = readDecisionRequest(decision, bare(fixture));
    expect(readDecisionRequest(decision, fixture)).toEqual(form);
    return writeDecisionRequest(decision, form).prefix;
  }
  return chatRequest(api as ChatApi).prefix;
}

// @doc docs/reference/ai.md#endpoints
describe("the version prefixes of the APIs", () => {
  test("each API's writer gives the prefix of the reference's table, and readers read with and without it", async () => {
    const table = rows(await read("docs/reference/ai.md"), "| API | URL | Prefix |");
    const apis = table.map(([api = ""]) => spans(api)[0] ?? "");
    expect(apis.sort()).toEqual(
      [
        "anthropic.messages",
        "openai.chat",
        "openai.responses",
        ...Object.keys(GENERATION),
        ...Object.keys(DECISION),
      ].sort(),
    );
    for (const [api = "", , prefix = ""] of table) {
      const id = spans(api)[0] ?? "";
      expect({ id, prefix: prefixOf(id) }).toEqual({
        id,
        prefix: prefix === "none" ? undefined : spans(prefix)[0],
      });
    }
  });

  test("polls and cancels carry the prefix, and a description with an absolute path none", () => {
    expect(pollGeneration("runway.videos", { id: "t-1" })).toMatchObject({
      method: "GET",
      prefix: "/v1",
      path: "/tasks/t-1",
    });
    expect(cancelGeneration("runway.videos", { id: "t-1", status: "queued" })).toMatchObject({
      method: "DELETE",
      prefix: "/v1",
      path: "/tasks/t-1",
    });
    expect(pollGeneration("kling.videos", { id: "t-1" })?.prefix).toBeUndefined();
    // BFL's tasks are polled at their polling_url only, so an id alone has no poll.
    // @decision .agents/decisions/261205_223626-ai-mappings-after-the-vendor-check.md#black-forest-labs
    expect(failure(() => pollGeneration("bfl.flux", { id: "t-1" })).code).toBe("AI_UNMAPPED");
    const polled = pollGeneration("bfl.flux", readGenerationTask("bfl.flux", S.start));
    expect(polled).toEqual({ method: "GET", path: S.POLLING_URL });
  });

  test("MiniMax's paths are below /v2, which a gateway takes off with fromRequest", async () => {
    const received = await fromRequest(
      new Request("https://gateway.example/minimax/v2/video_generation", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(M.minimaxText.body),
      }),
      { prefix: "/minimax/v2" },
    );
    expect(received.path).toBe("/video_generation");
    const written = writeGenerationRequest(
      "minimax.videos",
      readGenerationRequest("minimax.videos", received),
    );
    expect(written).toMatchObject({ prefix: "/v2", path: "/video_generation" });
    expect(toRequest("https://api.minimax.io", written).url).toBe(
      "https://api.minimax.io/v2/video_generation",
    );
    expect(pollGeneration("minimax.videos", { id: "7" })).toEqual({
      method: "GET",
      prefix: "/v2",
      path: "/query/video_generation/7",
    });
  });

  test("a prefix of another shape fails", () => {
    for (const prefix of ["/v1/x", "v1", "/", "/v 1", "/v1?x=1"]) {
      const http: AiHttpRequest = { method: "GET", prefix, path: "/x" };
      expect({ prefix, code: failure(() => toRequest("https://example/api", http)).code }).toEqual({
        prefix,
        code: "AI_INVALID",
      });
    }
  });
});

// @doc docs/reference/ai.md#endpoints
describe("chatHttp", () => {
  test("describes a request of each chat API: POST, the prefix /v1, its path, and the body", () => {
    const paths: Record<ChatApi, string> = {
      "anthropic.messages": "/messages",
      "openai.chat": "/chat/completions",
      "openai.responses": "/responses",
    };
    for (const [api, path] of Object.entries(paths) as [ChatApi, string][]) {
      const body = writeChatRequest(api, { ...chat, stream: true });
      expect(chatHttp(api, body)).toEqual({ method: "POST", prefix: "/v1", path, body });
    }
  });

  test("fails for a body that isn't an object, and for an API that isn't a chat API", () => {
    const list = [] as unknown as Record<string, unknown>;
    expect(failure(() => chatHttp("openai.chat", list)).code).toBe("AI_INVALID");
    expect(failure(() => chatHttp("openai.images" as ChatApi, {})).code).toBe("AI_INVALID");
  });
});

// @doc docs/reference/ai.md#endpoints
describe("toRequest at an endpoint", () => {
  test("sends requests where the decision's table of endpoints says", () => {
    const cases: [string | AiEndpoint, ChatApi, string][] = [
      ["https://api.openai.com", "openai.chat", "https://api.openai.com/v1/chat/completions"],
      ["https://api.openai.com", "openai.responses", "https://api.openai.com/v1/responses"],
      [
        { url: "https://api.openai.com/v1", versionPrefix: false },
        "openai.chat",
        "https://api.openai.com/v1/chat/completions",
      ],
      ["https://api.anthropic.com", "anthropic.messages", "https://api.anthropic.com/v1/messages"],
      ["https://example/api", "openai.chat", "https://example/api/v1/chat/completions"],
      ["https://example/api", "anthropic.messages", "https://example/api/v1/messages"],
      [
        { url: "https://example/api", versionPrefix: false },
        "openai.chat",
        "https://example/api/chat/completions",
      ],
      [
        { url: "https://example/api", versionPrefix: false },
        "anthropic.messages",
        "https://example/api/messages",
      ],
      [
        { url: "https://example/api/v3", versionPrefix: false },
        "openai.chat",
        "https://example/api/v3/chat/completions",
      ],
      [
        { url: "https://example/api/anthropic", versionPrefix: false },
        "anthropic.messages",
        "https://example/api/anthropic/messages",
      ],
      [
        { url: "https://example/api/v3/chat/completions", direct: true },
        "openai.chat",
        "https://example/api/v3/chat/completions",
      ],
    ];
    for (const [endpoint, api, url] of cases) {
      expect({ endpoint, url: toRequest(endpoint, chatRequest(api)).url }).toEqual({
        endpoint,
        url,
      });
    }
    const kling = writeGenerationRequest(
      "kling.videos",
      readGenerationRequest("kling.videos", R.klingTextToVideo),
    );
    expect(toRequest("https://api-singapore.klingai.com", kling).url).toBe(
      `https://api-singapore.klingai.com${R.klingTextToVideo.path}`,
    );
  });

  test("sends requests where the reference's table of endpoints says", async () => {
    const table = rows(await read("docs/reference/ai.md"), "| Endpoint | Requests go to |");
    expect(table.length).toBeGreaterThan(0);
    for (const [endpoint = "", targets = ""] of table) {
      for (const url of spans(targets)) {
        expect(toRequest(endpointOf(endpoint), chatRequest(chatApiOf(url))).url).toBe(url);
      }
    }
  });

  test("versionPrefix doesn't matter without a prefix, or with direct", () => {
    const poll = pollGeneration("kling.videos", { id: "t-1" }) as AiHttpRequest;
    const url = "https://api-singapore.klingai.com/tasks?task_ids=t-1";
    for (const versionPrefix of [true, false]) {
      expect(toRequest({ url: "https://api-singapore.klingai.com", versionPrefix }, poll).url).toBe(
        url,
      );
      const direct = { url: "https://gateway.example/chat", direct: true, versionPrefix };
      expect(toRequest(direct, chatRequest("openai.chat")).url).toBe(
        "https://gateway.example/chat",
      );
    }
  });

  test("a direct endpoint keeps the parameters of the path's query, after the URL's own", () => {
    const poll = pollGeneration("kling.videos", { id: "t-1" }) as AiHttpRequest;
    expect(toRequest({ url: "https://gateway.example/kling/tasks", direct: true }, poll).url).toBe(
      "https://gateway.example/kling/tasks?task_ids=t-1",
    );
    expect(
      toRequest({ url: "https://gateway.example/kling/tasks?x=1", direct: true }, poll).url,
    ).toBe("https://gateway.example/kling/tasks?x=1&task_ids=t-1");
  });

  test("an absolute path is used as it is, whatever the endpoint says", () => {
    const poll = pollGeneration("bfl.flux", readGenerationTask("bfl.flux", S.start));
    for (const endpoint of [
      "https://api.bfl.ai",
      { url: "https://api.bfl.ai", versionPrefix: false },
      { url: "https://api.bfl.ai/v1/flux-2-pro", direct: true },
    ]) {
      expect(toRequest(endpoint, poll as AiHttpRequest).url).toBe(S.POLLING_URL);
    }
  });

  test("appends to the URL's path as text, after its trailing slashes, and never resolves", () => {
    const request = chatRequest("openai.chat");
    expect(toRequest("https://example/api//", request).url).toBe(
      "https://example/api/v1/chat/completions",
    );
    expect(toRequest("https://example", request).url).toBe("https://example/v1/chat/completions");
    expect(toRequest("http://127.0.0.1:8080/", request).url).toBe(
      "http://127.0.0.1:8080/v1/chat/completions",
    );
  });

  test("keeps the URL's query on every request, and the path's parameters replace the URL's", () => {
    const azure = "https://x.example/openai?api-version=2024-10-21";
    expect(toRequest(azure, chatRequest("openai.chat")).url).toBe(
      "https://x.example/openai/v1/chat/completions?api-version=2024-10-21",
    );
    expect(toRequest({ url: azure, versionPrefix: false }, chatRequest("openai.chat")).url).toBe(
      "https://x.example/openai/chat/completions?api-version=2024-10-21",
    );
    const http: AiHttpRequest = { method: "GET", prefix: "/v1", path: "/x?api-version=2&a=1" };
    expect(toRequest("https://x.example/openai?api-version=1&b=2", http).url).toBe(
      "https://x.example/openai/v1/x?b=2&api-version=2&a=1",
    );
  });

  test("refuses URLs and endpoints that don't fit, without repeating credentials", () => {
    const request = chatRequest("openai.chat");
    for (const endpoint of [
      "not a url",
      "/v1",
      "ftp://example/api",
      "file:///tmp/api",
      "https://user@example/api",
      "https://user:s3cret@example/api",
      "https://example/api#part",
      "https://example/api#",
      { url: "https://example/api", versionprefix: false },
      { url: "https://example/api", direct: "yes" },
      { url: 42 },
      {},
    ] as (string | AiEndpoint)[]) {
      const error = failure(() => toRequest(endpoint, request));
      expect({ endpoint, code: error.code }).toEqual({ endpoint, code: "AI_INVALID" });
      expect(error.message).not.toContain("s3cret");
    }
  });

  test("AiEndpointSchema checks an endpoint in a device's configuration", () => {
    const config = v.object({ endpoint: AiEndpointSchema });
    expect(v.is(config, { endpoint: { url: "https://api.openai.com" } })).toBe(true);
    expect(
      v.is(config, { endpoint: { url: "http://127.0.0.1:8080/v3", versionPrefix: false } }),
    ).toBe(true);
    expect(v.is(config, { endpoint: { url: "https://x.example/chat", direct: true } })).toBe(true);
    for (const endpoint of [
      { url: "https://user:pass@example/api" },
      { url: "ws://example/api" },
      { url: "https://example/api", prefix: "/v2" },
      "https://example/api",
    ]) {
      expect(v.is(config, { endpoint })).toBe(false);
    }
  });
});

// @doc docs/guides/ai.md#endpoints
describe("the guide's endpoints", () => {
  test("its example and its table send requests where the guide says", async () => {
    const request = toRequest(
      "https://api.openai.com",
      chatHttp("openai.chat", writeChatRequest("openai.chat", chat)),
      { headers: { authorization: "Bearer k" } },
    );
    expect(request.method).toBe("POST");
    expect(request.url).toBe("https://api.openai.com/v1/chat/completions");
    expect(request.headers.get("authorization")).toBe("Bearer k");
    expect(request.headers.get("content-type")).toBe("application/json");
    const table = rows(await read("docs/guides/ai.md"), "| Endpoint | The request goes to |");
    expect(table.length).toBe(3);
    for (const [endpoint = "", target = ""] of table) {
      const url = spans(target)[0] ?? "";
      expect(toRequest(endpointOf(endpoint), chatRequest(chatApiOf(url))).url).toBe(url);
    }
  });
});
