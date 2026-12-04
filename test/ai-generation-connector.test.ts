/**
 * Tests of ai-generation/v1 in a rack: the AI device, with the setting of an API that answers at
 * once and of one that runs tasks, a caller that polls a task to its end, a cancel, a vendor
 * without one, and a vendor's error on a poll, which never reads as a task that failed.
 *
 * @decision .agents/decisions/261128_063814-ai-generation-formats.md#the-connector
 * @decision .agents/decisions/261128_063814-ai-generation-formats.md#tests
 * @decision .agents/decisions/261203_231022-ai-vendors.md#the-ai-device
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  aiDevice,
  type GenerationApi,
  type GenerationPort,
  type GenerationTask,
  generationClient,
  pack,
  unpack,
} from "racku/ai";
import { errorOf, useRacks } from "./fixtures/app.ts";

const PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
let upstream: ReturnType<typeof Bun.serve>;
const tasks = new Map<string, { polls: number; status: string }>();
let busy = false;

beforeAll(() => {
  upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      // Both APIs' paths are below their version prefix, /v1, as at the vendors' hosts.
      // @decision .agents/decisions/261203_194801-ai-endpoints.md#endpoints
      if (request.method === "POST" && url.pathname === "/v1/images/generations") {
        return Response.json({
          created: 1789000000,
          data: [{ b64_json: PNG }],
          output_format: "png",
        });
      }
      if (request.method === "POST" && url.pathname === "/v1/text_to_video") {
        const id = `task-${tasks.size + 1}`;
        tasks.set(id, { polls: 0, status: "PENDING" });
        return Response.json({ id });
      }
      const match = /^\/v1\/tasks\/(.+)$/.exec(url.pathname);
      const task = match === null ? undefined : tasks.get(match[1] as string);
      if (task === undefined || match === null)
        return Response.json({ error: "Not found" }, { status: 404 });
      if (request.method === "DELETE") {
        task.status = "CANCELLED";
        return new Response(null, { status: 204 });
      }
      if (busy) return Response.json({ error: "Too many requests" }, { status: 429 });
      task.polls++;
      if (task.status !== "CANCELLED") task.status = task.polls >= 2 ? "SUCCEEDED" : "RUNNING";
      return Response.json({
        id: match[1],
        status: task.status,
        createdAt: "2026-11-28T12:00:00Z",
        ...(task.status === "SUCCEEDED" ? { output: ["https://cdn.example/video.mp4"] } : {}),
      });
    },
  });
});
afterAll(() => upstream.stop(true));

const startRack = useRacks();
const generator = async (api: GenerationApi) => {
  const { running } = await startRack({ slots: { 1: aiDevice() } });
  const port = {
    start: (input, options) => running.call("ai.generation", "start", input, options),
    get: (input, options) => running.call("ai.generation", "get", input, options),
    cancel: (input, options) => running.call("ai.generation", "cancel", input, options),
  } as GenerationPort;
  // The caller holds the setting, and the client passes it with each call.
  return generationClient(port, { api, url: upstream.url.origin });
};

// @doc docs/reference/ai.md#the-generation-connector
// @doc docs/guides/ai.md#generating-images-and-videos
describe("the generation connector", () => {
  test("an API that answers at once gives a task that has succeeded", async () => {
    const images = await generator("openai.images");
    const task = (await images.start({
      output: "image",
      model: "gpt-image-2.6-flare",
      prompt: "An otter",
    })) as GenerationTask;
    expect(task.status).toBe("succeeded");
    expect(task.outputs?.[0]).toMatchObject({
      type: "image",
      media: { type: "data", mediaType: "image/png" },
    });
    expect(unpack(pack("generation.task", task), "generation.task").value).toEqual(task);
  });

  test("a caller polls a task to its end with get, sending back only its id, model, and extensions", async () => {
    const images = await generator("runway.videos");
    let task = (await images.start({
      output: "video",
      model: "gen4.5",
      prompt: "A lighthouse",
      width: 1280,
      height: 720,
      duration: 5,
    })) as GenerationTask;
    expect(task.status).toBe("queued");
    const seen: (string | undefined)[] = [];
    for (let polls = 0; polls < 5 && task.status !== "succeeded"; polls++) {
      task = (await images.get({
        id: task.id,
        model: task.model,
        extensions: task.extensions,
      })) as GenerationTask;
      seen.push(task.status);
    }
    expect(seen).toEqual(["running", "succeeded"]);
    expect(task.outputs?.[0]).toMatchObject({
      type: "video",
      media: { type: "url", url: "https://cdn.example/video.mp4" },
    });
  });

  test("cancel cancels a task that hasn't ended, and fails where the vendor can't", async () => {
    const images = await generator("runway.videos");
    const task = (await images.start({
      output: "video",
      model: "gen4.5",
      prompt: "A storm",
    })) as GenerationTask;
    const cancelled = (await images.cancel(task)) as GenerationTask;
    expect(cancelled.status).toBe("cancelled");
    const once = await generator("openai.images");
    const done = (await once.start({
      output: "image",
      model: "gpt-image-2.6-flare",
      prompt: "An otter",
    })) as GenerationTask;
    const error = await errorOf(once.cancel(done));
    expect(error.code).toBe("AI_UNMAPPED");
  });

  test("a vendor's 429 on a poll reaches the caller as AI_VENDOR, not as a task that failed", async () => {
    const images = await generator("runway.videos");
    const task = (await images.start({
      output: "video",
      model: "gen4.5",
      prompt: "Rain",
    })) as GenerationTask;
    busy = true;
    try {
      const error = await errorOf(images.get(task));
      expect(error.code).toBe("AI_VENDOR");
      expect((error.data as { error: { type: string } }).error.type).toBe("rate_limit");
    } finally {
      busy = false;
    }
  });
});
