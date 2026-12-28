/**
 * Tests of the vendors of racku/ai: settings and their errors, the header that every API reads
 * its key from, the headers and fields that a request adds, the request functions against fake
 * vendors, their failures, and clients that pass their settings through the AI device, switch
 * vendors between two requests, and survive a swap of the device.
 *
 * @decision .agents/decisions/261203_231022-ai-vendors.md
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import {
  type AiApi,
  type AiVendor,
  AiVendorSchema,
  aiDevice,
  type ChatApi,
  type ChatPort,
  type ChatRequest,
  type ChatStreamEvent,
  chatClient,
  type DecisionPort,
  decisionClient,
  type GenerationPort,
  type GenerationRequest,
  type GenerationTask,
  generationClient,
  readChatResponse,
  readChatStream,
  SseReader,
  sendChat,
  sendDecision,
  sendGeneration,
  sendGenerationPoll,
  streamChat,
  writeGenerationRequest,
} from "racku/ai";
import * as v from "valibot";
import aiDeviceFile from "../src/ai/device.ts";
import type { RackError } from "../src/errors.ts";
import * as F from "./fixtures/ai/chat.ts";
import { block, load } from "./fixtures/ai/guide.ts";
import { errorOf, ROOT, useRacks, waitFor } from "./fixtures/app.ts";

interface Received {
  path: string;
  headers: Record<string, string>;
  body: Record<string, unknown> | undefined;
  fields: Record<string, string> | undefined;
}

const received: Received[] = [];
let aborted = 0;
let upstream: ReturnType<typeof Bun.serve>;
const encoder = new TextEncoder();

/** How long the model `late` is silent, in ms: before its answer, or after its first piece. */
const LATE = 7_000;
/** The model `slow` streams its answer in this many pieces, with a pause before each, in ms. */
const SLOW_PIECES = 24;
const SLOW_PAUSE = 60;

/** The path of each chat API's requests, with its version prefix. */
const PATHS: Record<ChatApi, string> = {
  "anthropic.messages": "/v1/messages",
  "openai.chat": "/v1/chat/completions",
  "openai.responses": "/v1/responses",
};

const ANSWERS: Record<string, { whole: unknown; stream: string }> = {
  "/v1/messages": { whole: F.anthropicResponse, stream: F.anthropicStream },
  "/v1/chat/completions": { whole: F.chatResponse, stream: F.chatStream },
  "/v1/responses": { whole: F.responsesResponse, stream: F.responsesStream },
};

const messageStart = `event: message_start\ndata: ${JSON.stringify({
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
})}\n\n`;

beforeAll(() => {
  upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname.startsWith("/redirect")) return Response.redirect(`${url.origin}/v1/x`, 302);
      const headers: Record<string, string> = {};
      for (const [name, value] of request.headers) headers[name] = value;
      let body: Record<string, unknown> | undefined;
      let fields: Record<string, string> | undefined;
      const type = request.headers.get("content-type") ?? "";
      if (type.startsWith("multipart/form-data")) {
        fields = {};
        for (const [name, value] of await request.formData()) {
          if (typeof value === "string") fields[name] = value;
        }
      } else if (request.method === "POST") {
        body = (await request.json()) as Record<string, unknown>;
      }
      received.push({ path: url.pathname, headers, body, fields });
      request.signal.addEventListener("abort", () => aborted++);
      // A vendor that refuses every key, so that a test sees what each request carried.
      if (url.pathname.startsWith("/keys/")) {
        return Response.json({ error: { message: "Invalid key" } }, { status: 401 });
      }
      const model = body?.model;
      if (model === "busy") return Response.json(F.anthropicError.body, { status: 529 });
      if (model === "text-error") {
        return new Response("<html>Bad gateway</html>", {
          status: 502,
          headers: { "content-type": "text/html" },
        });
      }
      if (model === "hang") return new Promise<Response>(() => {});
      if (model === "late" && body?.stream !== true) await Bun.sleep(LATE);
      if (model === "stall" || model === "cut") {
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(encoder.encode(messageStart));
              if (model === "cut") controller.close();
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
      }
      // A gateway's paths end as the vendor's do, below a prefix of its own.
      const answer = Object.entries(ANSWERS).find(([path]) =>
        url.pathname.endsWith(path.slice("/v1".length)),
      )?.[1];
      if (answer === undefined) return Response.json({ error: "Not found" }, { status: 404 });
      if (body?.stream !== true) return Response.json(answer.whole);
      // The stream comes in small pieces, which split its events anywhere.
      const bytes = encoder.encode(answer.stream);
      const step = model === "slow" ? Math.ceil(bytes.length / SLOW_PIECES) : 97;
      return new Response(
        new ReadableStream({
          async start(controller) {
            for (let at = 0; at < bytes.length; at += step) {
              if (model === "late" && at === step) await Bun.sleep(LATE);
              if (model === "slow") await Bun.sleep(SLOW_PAUSE);
              controller.enqueue(bytes.subarray(at, at + step));
            }
            controller.close();
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      );
    },
  });
});
afterAll(() => upstream.stop(true));

const last = (): Received => received.at(-1) as Received;

const chat = (model?: string): ChatRequest => ({
  ...(model === undefined ? {} : { model }),
  maxOutputTokens: 64,
  messages: [{ role: "user", content: [{ type: "text", text: "Hello" }] }],
});

/** The events that a vendor's stream gives, read whole. */
function eventsOf(api: ChatApi, text: string): ChatStreamEvent[] {
  const sse = new SseReader();
  const reader = readChatStream(api);
  const events = [...sse.push(text), ...sse.end()].flatMap((event) => reader.push(event));
  return [...events, ...reader.end()];
}

async function collect(stream: ReadableStream<ChatStreamEvent>): Promise<ChatStreamEvent[]> {
  const events: ChatStreamEvent[] = [];
  for await (const event of stream) events.push(event);
  return events;
}

/** An error's message and data, as text, to look for values that must not be there. */
const shown = (error: RackError) => `${error.message} ${JSON.stringify(error.data)}`;

// @doc docs/reference/ai.md#vendors
describe("settings", () => {
  test("AiVendorSchema takes a setting, and its errors name fields, never their values", async () => {
    const setting = {
      api: "openai.chat",
      url: "https://example/api/v3",
      versionPrefix: false,
      key: "k",
      headers: { "x-gateway": "g" },
      body: { service_tier: "priority" },
      model: "gpt-5",
    };
    expect(v.safeParse(AiVendorSchema, setting).success).toBe(true);
    // Each setting fails, and the value after it may not show in the error.
    const bad: [unknown, string][] = [
      [{ api: "openai.chat", apiKey: "sk-secret-1" }, "sk-secret-1"],
      [{ api: "openai.chat", key: "", headers: { "x-a": "secret-2" } }, "secret-2"],
      [{ api: "openai.chat", headers: { "x-a": "bearer secret-3\r\n" } }, "secret-3"],
      [{ api: "openai.chat", url: "https://user:secret-4@example.com" }, "secret-4"],
      [{ api: "openai.chat", body: { deep: [new Date(0)] }, key: "secret-5" }, "secret-5"],
      [{ api: "not-an-api", key: "secret-6" }, "secret-6"],
    ];
    for (const [vendor, secret] of bad) {
      const error = await errorOf(sendChat(vendor as AiVendor, chat()));
      expect(error.code).toBe("AI_INVALID");
      expect(shown(error)).not.toContain(secret);
      const client = (() => {
        try {
          chatClient({} as ChatPort, vendor as AiVendor);
        } catch (thrown) {
          return thrown as RackError;
        }
        throw new Error("expected chatClient to throw");
      })();
      expect(client.code).toBe("AI_INVALID");
      expect(shown(client)).not.toContain(secret);
    }
  });

  test("a setting of another kind, or of an API without a URL of its own, fails", async () => {
    const sent = received.length;
    expect((await errorOf(sendChat({ api: "bfl.flux" }, chat()))).code).toBe("AI_INVALID");
    const image = { output: "image" as const, prompt: "p" };
    expect((await errorOf(sendGeneration({ api: "openai.chat" }, image))).code).toBe("AI_INVALID");
    const veo = await errorOf(
      sendGeneration({ api: "google.veo", key: "k" }, { output: "video", model: "m", prompt: "p" }),
    );
    expect(veo.code).toBe("AI_INVALID");
    expect(veo.message).toContain("url");
    const clef = await errorOf(
      sendDecision(
        { api: "cloudflare.clef" },
        { model: "m", input: "x", questions: [{ type: "boolean", instructions: "q?" }] },
      ),
    );
    expect(clef.code).toBe("AI_INVALID");
    expect(received.length).toBe(sent);
  });
});

/** A request of each API that its writer accepts. */
function requestOf(api: AiApi): () => Promise<unknown> {
  const vendor: AiVendor = { api, url: `${upstream.url.origin}/keys`, key: `key-of-${api}` };
  if (api === "anthropic.messages" || api === "openai.chat" || api === "openai.responses") {
    return () => sendChat(vendor, chat("m"));
  }
  if (
    api === "typesafe.systemone" ||
    api === "openai.decisions" ||
    api === "openrouter.decisions" ||
    api === "perplexity.decisions" ||
    api === "cloudflare.clef"
  ) {
    return () =>
      sendDecision(vendor, {
        model: "m",
        input: "x",
        questions: [{ type: "boolean", instructions: "q?" }],
      });
  }
  const video = /videos|veo|generations/.test(api);
  return () =>
    sendGeneration(vendor, {
      output: video ? "video" : "image",
      model: "m",
      prompt: "p",
      // MiniMax requires these, and a ratio for text to video.
      ...(api === "minimax.videos"
        ? { resolution: "1080p", duration: 6, aspectRatio: "16:9" }
        : {}),
    });
}

// @doc docs/reference/ai.md#where-the-key-goes
describe("the key's header", () => {
  const APIS: AiApi[] = [
    "anthropic.messages",
    "openai.chat",
    "openai.responses",
    "openai.images",
    "google.images",
    "stability.images",
    "bfl.flux",
    "xai.images",
    "ark.images",
    "google.veo",
    "runway.videos",
    "kling.videos",
    "minimax.videos",
    "luma.generations",
    "ark.videos",
    "alibaba.videos",
    "xai.videos",
    "typesafe.systemone",
    "openai.decisions",
    "openrouter.decisions",
    "perplexity.decisions",
    "cloudflare.clef",
  ];
  const OWN: Record<string, string> = {
    "bfl.flux": "x-key",
    "google.images": "x-goog-api-key",
  };

  test("every API gets its key in the header that it reads it from, and only there", async () => {
    for (const api of APIS) {
      const error = await errorOf(requestOf(api)());
      expect({ api, code: error.code }).toEqual({ api, code: "AI_VENDOR" });
      const { headers } = last();
      const key = `key-of-${api}`;
      const name = OWN[api];
      if (name === undefined) {
        expect({ api, auth: headers.authorization }).toEqual({ api, auth: `Bearer ${key}` });
      } else {
        expect({ api, key: headers[name], auth: headers.authorization }).toEqual({
          api,
          key,
          auth: undefined,
        });
      }
      const carrying = Object.keys(headers).filter((header) => headers[header]?.includes(key));
      expect({ api, carrying }).toEqual({ api, carrying: [name ?? "authorization"] });
    }
  });

  test("Anthropic's requests carry anthropic-version, and a setting without a key no credential", async () => {
    await sendChat({ api: "anthropic.messages", url: upstream.url.origin }, chat("m"));
    expect(last().headers["anthropic-version"]).toBe("2026-10-21");
    expect(last().headers.authorization).toBeUndefined();
    await sendChat({ api: "openai.chat", url: upstream.url.origin }, chat("m"));
    expect(last().headers.authorization).toBeUndefined();
  });
});

// @doc docs/reference/ai.md#headers-and-fields-that-a-request-adds
describe("what a request adds", () => {
  test("headers apply in order, the key's last, and content-type stays the body's", async () => {
    await errorOf(
      sendGeneration(
        {
          api: "runway.videos",
          url: `${upstream.url.origin}/keys`,
          key: "k",
          headers: {
            "X-Runway-Version": "2099-01-01",
            "x-trace": "setting",
            "Content-Type": "text/plain",
            authorization: "Bearer other",
          },
        },
        { output: "video", model: "gen4.5", prompt: "p" },
        { headers: { "X-Trace": "call", "x-call": "1" } },
      ),
    );
    expect(last().headers).toMatchObject({
      "x-runway-version": "2099-01-01",
      "x-trace": "call",
      "x-call": "1",
      "content-type": "application/json",
      authorization: "Bearer k",
    });
  });

  test("anthropic-version in the headers is the version that the writer writes for", async () => {
    await sendChat(
      {
        api: "anthropic.messages",
        url: upstream.url.origin,
        headers: { "anthropic-version": "2023-06-01" },
      },
      chat("m"),
    );
    expect(last().headers["anthropic-version"]).toBe("2023-06-01");
    const sent = received.length;
    const error = await errorOf(
      sendChat({ api: "anthropic.messages", url: upstream.url.origin }, chat("m"), {
        headers: { "anthropic-version": "2020-01-01" },
      }),
    );
    expect(error.code).toBe("AI_INVALID");
    expect(received.length).toBe(sent);
  });

  test("body merges into the vendor's body: the call's over the setting's, over the request's extensions", async () => {
    await sendChat(
      {
        api: "openai.chat",
        url: upstream.url.origin,
        body: { service_tier: "priority", metadata: { a: "1", b: "2" } },
      },
      { ...chat("m"), extensions: { "openai.chat": { service_tier: "flex", user: "u" } } },
      { body: { prompt_cache_key: "session-1", metadata: { b: "3" } } },
    );
    expect(last().body).toMatchObject({
      model: "m",
      service_tier: "priority",
      user: "u",
      prompt_cache_key: "session-1",
      metadata: { a: "1", b: "3" },
    });
  });

  test("body's fields reach a multipart body, where the writer puts the API's extensions", async () => {
    await errorOf(
      sendGeneration(
        {
          api: "stability.images",
          url: `${upstream.url.origin}/keys`,
          body: { style_preset: "anime" },
        },
        { output: "image", model: "core", prompt: "A lighthouse" },
      ),
    );
    expect(last().fields).toMatchObject({ prompt: "A lighthouse", style_preset: "anime" });
  });

  test("the setting's model goes into a request that names none, and a request's own stays", async () => {
    const vendor: AiVendor = { api: "openai.chat", url: upstream.url.origin, model: "gpt-5" };
    await sendChat(vendor, chat());
    expect(last().body?.model).toBe("gpt-5");
    await sendChat(vendor, chat("gpt-5-mini"));
    expect(last().body?.model).toBe("gpt-5-mini");
  });
});

// @doc docs/reference/ai.md#request-functions
describe("the request functions", () => {
  for (const api of ["anthropic.messages", "openai.chat", "openai.responses"] as const) {
    test(`sendChat and streamChat send ${api}'s requests, and read its answers`, async () => {
      const vendor: AiVendor = { api, url: upstream.url.origin, key: "k" };
      const path = PATHS[api];
      const response = await sendChat(vendor, chat("m"));
      expect(last()).toMatchObject({ path, body: { stream: false } });
      expect(response).toEqual(readChatResponse(api, ANSWERS[path]?.whole));
      const events = await collect(await streamChat(vendor, chat("m")));
      expect(last().body?.stream).toBe(true);
      expect(events).toEqual(eventsOf(api, ANSWERS[path]?.stream ?? ""));
    });
  }

  test("a poll goes nowhere but the API's hosts", async () => {
    const sent = received.length;
    const error = await errorOf(
      sendGenerationPoll(
        { api: "bfl.flux", key: "secret-key" },
        {
          id: "t",
          status: "running",
          extensions: { "bfl.flux": { polling_url: "https://evil.example/steal" } },
        },
      ),
    );
    expect(error.code).toBe("AI_INVALID");
    expect(received.length).toBe(sent);
  });

  test("a poll of an API that answers at once gives the task as it is", async () => {
    const task = { id: "t", status: "succeeded" as const };
    expect(await sendGenerationPoll({ api: "openai.images" }, task)).toBe(task);
  });

  // @doc docs/reference/ai.md#black-forest-labs
  test("a task that a poll answered with polls again at BFL's polling URL, which polls don't repeat", async () => {
    const polling = "https://api.eu1.bfl.ai/v1/get_result?id=t1";
    const empty = { result: null, progress: null, details: null, preview: null };
    const answers = [
      { id: "t1", polling_url: polling },
      { id: "t1", status: "Pending", ...empty },
      { ...empty, id: "t1", status: "Ready", result: { sample: "https://delivery.bfl.ai/t1.png" } },
    ];
    const asked: { method: string; url: string; key: string | null }[] = [];
    // BFL's polling URLs are on its hosts, over https, which no fake vendor on 127.0.0.1 is.
    const answer = async (input: string | URL | Request): Promise<Response> => {
      const request = input as Request;
      asked.push({ method: request.method, url: request.url, key: request.headers.get("x-key") });
      return Response.json(answers[asked.length - 1]);
    };
    // The fake answers requests only; fetch's preconnect isn't used.
    const fake = spyOn(globalThis, "fetch").mockImplementation(answer as typeof fetch);
    try {
      const vendor: AiVendor = { api: "bfl.flux", key: "bfl-key" };
      const start = await sendGeneration(vendor, {
        output: "image",
        model: "flux-2-pro",
        prompt: "A lighthouse",
      });
      const pending = await sendGenerationPoll(vendor, start);
      expect(pending.status).toBe("queued");
      const ready = await sendGenerationPoll(vendor, pending);
      expect(ready.status).toBe("succeeded");
      expect(asked).toEqual([
        { method: "POST", url: "https://api.bfl.ai/v1/flux-2-pro", key: "bfl-key" },
        { method: "GET", url: polling, key: "bfl-key" },
        { method: "GET", url: polling, key: "bfl-key" },
      ]);
    } finally {
      fake.mockRestore();
    }
  });

  // BFL's FLUX 3 guide: "A failed task can come back as HTTP 503 with a normal JSON body. Read
  // status from the body before treating a 503 as a retryable outage."
  // @doc docs/reference/ai.md#black-forest-labs
  // @doc docs/reference/ai.md#request-functions
  // @doc docs/reference/ai.md#failures
  // @decision .agents/decisions/261205_223626-ai-mappings-after-the-vendor-check.md#black-forest-labs
  test("a poll that BFL answers with 503 and the task gives the task, which failed; any other 503 is AI_VENDOR", async () => {
    const polling = "https://api.eu1.bfl.ai/v1/get_result?id=t2";
    const failed = { id: "t2", status: "Error", result: null, progress: null, details: null };
    const answers = [
      () => Response.json({ ...failed, preview: null }, { status: 503 }),
      () => Response.json({ detail: "Service Unavailable" }, { status: 503 }),
      // A start isn't a poll: its 503 is an error, whatever its body.
      () => Response.json({ ...failed, preview: null }, { status: 503 }),
    ];
    let asked = 0;
    // BFL's polling URLs are on its hosts, over https, which no fake vendor on 127.0.0.1 is.
    const answer = async (): Promise<Response> => {
      const next = answers[asked++];
      if (next === undefined) throw new Error("a request that the test doesn't expect");
      return next();
    };
    const fake = spyOn(globalThis, "fetch").mockImplementation(answer as unknown as typeof fetch);
    try {
      const vendor: AiVendor = { api: "bfl.flux", key: "bfl-key" };
      const task: GenerationTask = {
        id: "t2",
        status: "running",
        extensions: { "bfl.flux": { polling_url: polling } },
      };
      expect(await sendGenerationPoll(vendor, task)).toEqual({
        id: "t2",
        status: "failed",
        error: { message: "Error", code: "Error" },
        extensions: { "bfl.flux": { polling_url: polling } },
      });
      const outage = await errorOf(sendGenerationPoll(vendor, task));
      expect(outage.code).toBe("AI_VENDOR");
      expect(outage.data).toEqual({
        error: { message: "Service Unavailable", type: "overloaded", status: 503 },
      });
      const start = await errorOf(
        sendGeneration(vendor, { output: "image", model: "flux-2-pro", prompt: "p" }),
      );
      expect(start.code).toBe("AI_VENDOR");
      expect(asked).toBe(3);
    } finally {
      fake.mockRestore();
    }
  });

  // BytePlus's page of Seedream's streaming answers: stream: true answers with server-sent events.
  // @doc docs/reference/ai.md#seedream
  // @doc docs/reference/ai.md#request-functions
  // @decision .agents/decisions/261205_223626-ai-mappings-after-the-vendor-check.md#seedream
  test("sendGeneration fails with AI_UNMAPPED before it sends Seedream's stream: true", async () => {
    const sent = received.length;
    const request: GenerationRequest = {
      output: "image",
      model: "seedream-5-0-260128",
      prompt: "A lighthouse",
    };
    const streamed = { ...request, extensions: { "ark.images": { stream: true } } };
    for (const [setting, form] of [
      [{ api: "ark.images", url: upstream.url.origin }, streamed],
      [{ api: "ark.images", url: upstream.url.origin, body: { stream: true } }, request],
    ] as [AiVendor, GenerationRequest][]) {
      const error = await errorOf(sendGeneration(setting, form));
      expect(error.code).toBe("AI_UNMAPPED");
      expect(error.data).toEqual({
        api: "ark.images",
        items: [
          { api: "ark.images", kind: "field", path: "stream", value: true, otherwise: "fail" },
        ],
      });
    }
    expect(received.length).toBe(sent);
    // The writer keeps the field, for a caller that reads the stream itself.
    expect(writeGenerationRequest("ark.images", streamed).body).toMatchObject({ stream: true });
  });
});

// @doc docs/reference/ai.md#failures
describe("failures", () => {
  const anthropic = (): AiVendor => ({ api: "anthropic.messages", url: upstream.url.origin });

  test("a vendor's error is AI_VENDOR, from a JSON body or a text body", async () => {
    const json = await errorOf(sendChat(anthropic(), chat("busy")));
    expect(json.code).toBe("AI_VENDOR");
    expect((json.data as { error: unknown }).error).toMatchObject({
      type: "overloaded",
      status: 529,
    });
    const text = await errorOf(sendChat(anthropic(), chat("text-error")));
    expect(text.code).toBe("AI_VENDOR");
    expect((text.data as { error: unknown }).error).toMatchObject({ status: 502 });
  });

  test("a vendor that can't be reached, or redirects, is AI_VENDOR of the type server, without the URL's path or query", async () => {
    const refused = await errorOf(
      sendChat(
        { api: "openai.chat", url: "http://127.0.0.1:1/secret-path?token=secret-q" },
        chat("m"),
      ),
    );
    expect(refused.code).toBe("AI_VENDOR");
    expect((refused.data as { error: unknown }).error).toMatchObject({ type: "server" });
    expect(shown(refused)).toContain("127.0.0.1:1");
    expect(shown(refused)).not.toContain("secret");
    const redirected = await errorOf(
      sendChat(
        { api: "openai.chat", url: `${upstream.url.origin}/redirect?token=secret-r` },
        chat("m"),
      ),
    );
    expect(redirected.code).toBe("AI_VENDOR");
    expect(redirected.message).toContain("redirected");
    expect(shown(redirected)).not.toContain("secret");
  });

  test("a request that the vendor doesn't answer in time is AI_VENDOR of the type timeout, and stops", async () => {
    const before = aborted;
    const error = await errorOf(sendChat(anthropic(), chat("hang"), { timeout: 200 }));
    expect(error.code).toBe("AI_VENDOR");
    expect((error.data as { error: unknown }).error).toMatchObject({ type: "timeout" });
    await waitFor(() => (aborted > before ? true : undefined));
  });

  test("a stream whose next chunk doesn't come in time fails with AI_VENDOR of the type timeout", async () => {
    const stream = await streamChat(anthropic(), chat("stall"), { timeout: 300 });
    const reader = stream.getReader();
    expect((await reader.read()).value).toMatchObject({ type: "start", id: "msg_s" });
    const error = await errorOf(reader.read());
    expect(error.code).toBe("AI_VENDOR");
    expect((error.data as { error: unknown }).error).toMatchObject({ type: "timeout" });
  });

  // Bun's fetch gives up on a silent connection after 5 minutes, by default. The child's fetch does
  // after 1 to 5 s: Bun looks at its timers every 4 s.
  test("a request waits as long as its timeout says, however long Bun's fetch lets a connection be silent", async () => {
    const code = `
      import { sendChat, streamChat } from "racku/ai";
      const vendor = { api: "openai.chat", url: "${upstream.url.origin}", key: "k", model: "late" };
      const request = { messages: [{ role: "user", content: [{ type: "text", text: "Hello" }] }] };
      const whole = async () => (await sendChat(vendor, request)).choices.length;
      const events = async () => (await Array.fromAsync(await streamChat(vendor, request))).at(-1);
      const outcome = (work) => work.catch((error) => error.name + ": " + error.message);
      console.log(JSON.stringify(await Promise.all([outcome(whole()), outcome(events())])));
    `;
    const child = Bun.spawn([process.execPath, "-e", code], {
      cwd: ROOT,
      env: { ...process.env, BUN_CONFIG_HTTP_IDLE_TIMEOUT: "1" },
      stdout: "pipe",
      stderr: "inherit",
    });
    expect(JSON.parse(await new Response(child.stdout).text())).toEqual([1, { type: "end" }]);
  }, 30_000);

  test("the caller's abort fails the request with its reason", async () => {
    const controller = new AbortController();
    const reason = new Error("the caller went away");
    setTimeout(() => controller.abort(reason), 50);
    let caught: unknown;
    try {
      await sendChat(anthropic(), chat("hang"), { signal: controller.signal });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBe(reason);
  });

  test("an answer beyond maxBytes is AI_LIMIT, and a stream cut before its end AI_INVALID", async () => {
    const big = await errorOf(sendChat(anthropic(), chat("m"), { maxBytes: 10 }));
    expect(big.code).toBe("AI_LIMIT");
    const stream = await streamChat(anthropic(), chat("cut"));
    const error = await errorOf(collect(stream));
    expect(error.code).toBe("AI_INVALID");
  });
});

// @doc docs/guides/ai.md#vendors
describe("the guide's vendors", () => {
  test("another vendor, or a gateway under a prefix of its own, is another setting", async () => {
    const claude: AiVendor = {
      api: "anthropic.messages",
      url: upstream.url.origin,
      key: "anthropic-key",
      model: "claude-opus-5-5",
    };
    const reply = await sendChat(claude, chat());
    expect(reply).toEqual(readChatResponse("anthropic.messages", F.anthropicResponse));
    const gateway: AiVendor = {
      api: "openai.chat",
      url: `${upstream.url.origin}/api/v3`,
      versionPrefix: false,
      key: "gateway-key",
      model: "gpt-5",
    };
    const events = await collect(
      await streamChat(gateway, chat(), { body: { prompt_cache_key: "session-1" } }),
    );
    expect(events).toEqual(eventsOf("openai.chat", F.chatStream));
    expect(last()).toMatchObject({
      path: "/api/v3/chat/completions",
      headers: { authorization: "Bearer gateway-key" },
      body: { model: "gpt-5", stream: true, prompt_cache_key: "session-1" },
    });
  });

  // @decision .agents/decisions/261227_204509-ai-chat-of-other-vendors.md#documentation
  test("a vendor that knows only max_tokens gets it from the body of its setting, for a request without maxOutputTokens", async () => {
    const source = `import type { AiVendor } from "racku/ai";
${block("const deepSeek =").code}
const checked: AiVendor = deepSeek;
export { checked as deepSeek };
`;
    const { deepSeek } = await load<{ deepSeek: AiVendor }>(source);
    const vendor = { ...deepSeek, url: upstream.url.origin, key: "deepseek-key" };
    const { maxOutputTokens, ...request } = chat();
    await sendChat(vendor, request);
    expect(last()).toMatchObject({
      path: "/chat/completions",
      headers: { authorization: "Bearer deepseek-key" },
      body: { model: "deepseek-v4-pro", max_tokens: 1024 },
    });
    expect(last().body).not.toHaveProperty("max_completion_tokens");
    // With it, the writer names it as OpenAI does.
    await sendChat(vendor, { ...request, maxOutputTokens });
    expect(last().body).toMatchObject({ max_tokens: 1024, max_completion_tokens: 64 });
  }, 60_000);
});

// @doc docs/reference/limits.md#rackuai
describe("the bounds of requests and clients", () => {
  test("a client's calls wait 600 s for chat and generation, and 30 s for decisions, by default", async () => {
    const seen: (number | undefined)[] = [];
    const port = (input: unknown, options?: { timeout?: number }) => {
      seen.push(options?.timeout);
      return Promise.resolve(input as never);
    };
    const vendor = (api: AiApi): AiVendor => ({ api });
    await chatClient({ complete: port, stream: port }, vendor("openai.chat")).complete(chat());
    await generationClient({ start: port, get: port, cancel: port }, vendor("bfl.flux")).start({
      output: "image",
      prompt: "p",
    });
    await decisionClient({ decide: port }, vendor("typesafe.systemone")).decide({
      input: "x",
      questions: [{ type: "boolean", instructions: "q?" }],
    });
    await chatClient({ complete: port, stream: port }, vendor("openai.chat"), {
      timeout: 5_000,
    }).complete(chat(), {});
    expect(seen).toEqual([600_000, 600_000, 30_000, 5_000]);
  });

  test("a request waits 600 s and reads 64 MiB of an answer, by default", async () => {
    const source = await Bun.file(new URL("../src/ai/vendors.ts", import.meta.url)).text();
    expect(source).toContain("const TIMEOUT = 600_000;");
    expect(source).toContain("const maxBytes = options.maxBytes ?? HTTP_MAX_BYTES;");
    const http = await Bun.file(new URL("../src/ai/http.ts", import.meta.url)).text();
    expect(http).toContain("export const HTTP_MAX_BYTES = 64 * 1024 * 1024;");
  });
});

// @doc docs/reference/ai.md#the-ai-device
// @doc docs/reference/ai.md#clients
describe("the AI device and clients", () => {
  const startRack = useRacks();
  const portsOf = async () => {
    const { running } = await startRack({ slots: { 1: aiDevice() } });
    const chatPort: ChatPort = {
      complete: (input, options) => running.call("ai.chat", "complete", input, options),
      stream: (input, options) => running.call("ai.chat", "stream", input, options),
    } as ChatPort;
    const generationPort = {
      start: (input, options) => running.call("ai.generation", "start", input, options),
      get: (input, options) => running.call("ai.generation", "get", input, options),
      cancel: (input, options) => running.call("ai.generation", "cancel", input, options),
    } as GenerationPort;
    const decisionPort = {
      decide: (input, options) => running.call("ai.decision", "decide", input, options),
    } as DecisionPort;
    return { running, chatPort, generationPort, decisionPort };
  };

  test("a chat client switches vendors and keys with use(), between two requests", async () => {
    const { chatPort } = await portsOf();
    const client = chatClient(chatPort, {
      api: "anthropic.messages",
      url: upstream.url.origin,
      key: "anthropic-key",
      model: "claude-opus-5-5",
    });
    const first = await client.complete(chat());
    expect(first).toEqual(readChatResponse("anthropic.messages", F.anthropicResponse));
    expect(last()).toMatchObject({
      path: "/v1/messages",
      headers: { authorization: "Bearer anthropic-key" },
      body: { model: "claude-opus-5-5" },
    });
    client.use({ api: "openai.chat", url: upstream.url.origin, key: "openai-key", model: "gpt-5" });
    const second = await client.complete(chat());
    expect(second).toEqual(readChatResponse("openai.chat", F.chatResponse));
    expect(last()).toMatchObject({
      path: "/v1/chat/completions",
      headers: { authorization: "Bearer openai-key" },
      body: { model: "gpt-5" },
    });
    const events = await collect(await client.stream(chat()));
    expect(events).toEqual(eventsOf("openai.chat", F.chatStream));
  });

  test("a call's headers and fields reach the vendor through the device", async () => {
    const { chatPort } = await portsOf();
    const client = chatClient(chatPort, {
      api: "openai.chat",
      url: upstream.url.origin,
      body: { service_tier: "priority" },
    });
    await client.complete(chat("m"), {
      headers: { "x-session-id": "s1" },
      body: { prompt_cache_key: "s1" },
    });
    expect(last()).toMatchObject({
      headers: { "x-session-id": "s1" },
      body: { service_tier: "priority", prompt_cache_key: "s1" },
    });
  });

  test("the device refuses a setting of another kind, and the rack one that doesn't fit, without its values", async () => {
    const { running } = await portsOf();
    const other = await errorOf(
      running.call("ai.chat", "complete", { vendor: { api: "bfl.flux" }, request: chat("m") }),
    );
    expect(other.code).toBe("AI_INVALID");
    const unfit = await errorOf(
      running.call("ai.chat", "complete", {
        vendor: { api: "openai.chat", apiKey: "sk-secret-6" },
        request: chat("m"),
      }),
    );
    expect(unfit.code).toBe("RACK_INVALID_INPUT");
    expect(shown(unfit)).not.toContain("sk-secret-6");
  });

  test("generation and decision clients pass their settings through the device", async () => {
    const { generationPort, decisionPort } = await portsOf();
    const images = generationClient(generationPort, {
      api: "bfl.flux",
      url: `${upstream.url.origin}/keys`,
      key: "bfl-key",
    });
    const started = await errorOf(
      images.start({ output: "image", model: "flux-2-pro", prompt: "p" }),
    );
    expect(started.code).toBe("AI_VENDOR");
    expect(last().headers["x-key"]).toBe("bfl-key");
    const decide = decisionClient(decisionPort, {
      api: "typesafe.systemone",
      url: `${upstream.url.origin}/keys`,
      key: "jev-key",
    });
    const answered = await errorOf(
      decide.decide({
        model: "m",
        input: "x",
        questions: [{ type: "boolean", instructions: "q?" }],
      }),
    );
    expect(answered.code).toBe("AI_VENDOR");
    expect(last().headers.authorization).toBe("Bearer jev-key");
  });

  // @doc docs/guides/ai.md#the-chat-connector
  test("a chat client's timeout bounds an answer that comes whole, and of a stream the time in which nothing comes, not its length", async () => {
    const { chatPort } = await portsOf();
    const timeout = 1_000;
    const client = chatClient(
      chatPort,
      { api: "openai.chat", url: upstream.url.origin, key: "k" },
      { timeout },
    );
    const started = performance.now();
    const events = await collect(await client.stream(chat("slow")));
    expect(events).toEqual(eventsOf("openai.chat", F.chatStream));
    expect(performance.now() - started).toBeGreaterThan(timeout);
    const before = aborted;
    const failures = await Promise.all([
      errorOf(client.complete(chat("hang"))),
      errorOf(client.stream(chat("hang"))),
      client.stream(chat("stall")).then((stream) => errorOf(collect(stream))),
    ]);
    expect(failures.map(({ code }) => code)).toEqual(Array(3).fill("RACK_TIMEOUT"));
    // The device ends the vendor's requests too.
    await waitFor(() => (aborted >= before + 3 ? true : undefined));
  });

  // @doc docs/reference/limits.md#rackuai
  test("the AI device's requests wait as long as their calls do, past the default of the request functions", async () => {
    type Handler = (input: unknown, call: { signal: AbortSignal }) => Promise<unknown>;
    const ports = (await aiDeviceFile.powerOn?.({} as never)) as unknown as Record<
      "chat" | "generation" | "decision",
      Record<string, Handler>
    >;
    const url = `${upstream.url.origin}/keys`;
    const chats = { vendor: { api: "openai.chat", url }, request: chat("m") };
    const images = { output: "image", model: "flux-2-pro", prompt: "p" };
    const task = { api: "runway.videos", id: "t", status: "running", outputs: [] };
    const questions = [{ type: "boolean", instructions: "q?" }];
    const calls: ["chat" | "generation" | "decision", string, unknown][] = [
      ["chat", "complete", chats],
      ["chat", "stream", chats],
      ["generation", "start", { vendor: { api: "bfl.flux", url }, request: images }],
      ["generation", "get", { vendor: { api: "runway.videos", url }, task }],
      ["generation", "cancel", { vendor: { api: "runway.videos", url }, task }],
      [
        "decision",
        "decide",
        {
          vendor: { api: "typesafe.systemone", url },
          request: { model: "m", input: "x", questions },
        },
      ],
    ];
    const timers = spyOn(globalThis, "setTimeout");
    try {
      const codes = calls.map(([port, member, input]) =>
        errorOf(
          ports[port][member]?.(input, {
            signal: new AbortController().signal,
          }) as Promise<unknown>,
        ).then(({ code }) => code),
      );
      // The vendor refuses every key, so each call made its request.
      expect(await Promise.all(codes)).toEqual(Array(calls.length).fill("AI_VENDOR"));
      const waits = timers.mock.calls.map(([, ms]) => ms ?? 0).filter((ms) => ms >= 600_000);
      expect(waits).toEqual(Array(calls.length).fill(2_147_483_647));
    } finally {
      timers.mockRestore();
    }
  });

  test("a swap of the device between two requests loses nothing", async () => {
    const { running, chatPort } = await portsOf();
    const client = chatClient(chatPort, { api: "openai.chat", url: upstream.url.origin, key: "k" });
    await client.complete(chat("m"));
    await running.swap("ai");
    expect(await client.complete(chat("m"))).toEqual(
      readChatResponse("openai.chat", F.chatResponse),
    );
    expect(last().headers.authorization).toBe("Bearer k");
  });
});
