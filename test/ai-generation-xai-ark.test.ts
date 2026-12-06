/**
 * Tests of xAI's images and videos, `xai.images` and `xai.videos`, and of Seedream and Seedance on
 * Ark, `ark.images` and `ark.videos`: round trips of their requests, starts, polls, and results;
 * each line of their mappings; their statuses, polls, and cancels; what they have no equivalent
 * for, with its default; conversions into xAI's APIs; and their errors.
 *
 * @decision .agents/decisions/261128_063814-ai-generation-formats.md#tests
 * @decision .agents/decisions/261128_063814-ai-generation-formats.md#the-mappings
 * @decision .agents/decisions/261128_063814-ai-generation-formats.md#what-fails-without-a-fallback
 * @decision .agents/decisions/261128_063814-ai-generation-formats.md#the-connector
 */
import { describe, expect, test } from "bun:test";
import {
  type AiHttpRequest,
  type AiHttpResponse,
  cancelGeneration,
  convertGenerationRequest,
  convertGenerationTask,
  type Fallback,
  type GenerationApi,
  type GenerationInput,
  type GenerationRequest,
  type GenerationTask,
  type Media,
  pollGeneration,
  readError,
  readGenerationRequest,
  readGenerationTask,
  writeError,
  writeGenerationRequest,
  writeGenerationTask,
} from "racku/ai";
import { RackError } from "../src/errors.ts";
import * as F from "./fixtures/ai/generation/xai-ark.ts";

function codeOf(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    if (error instanceof RackError) return error.code;
    throw error;
  }
  return "none";
}

/** Runs a write with a fallback that records each unmapped item as "kind path default". */
function unmapped(run: (fallback: Fallback) => unknown): { code: string; items: string[] } {
  const items: string[] = [];
  const code = codeOf(() =>
    run((item) => {
      items.push(`${item.kind} ${item.path} ${item.otherwise}`);
      return undefined;
    }),
  );
  return { code, items };
}

const png: Media = { type: "data", data: Uint8Array.fromBase64(F.PNG), mediaType: "image/png" };
const wav: Media = { type: "data", data: Uint8Array.fromBase64(F.WAV), mediaType: "audio/wav" };
const url = (href: string, mediaType?: string): Media =>
  mediaType === undefined ? { type: "url", url: href } : { type: "url", url: href, mediaType };
const input = (type: GenerationInput["type"], role: string, media: Media): GenerationInput => ({
  type,
  role,
  media,
});

/** Writes a task as the answer to a poll and as the answer to a start. */
const asPoll = (api: GenerationApi, task: GenerationTask) => writeGenerationTask(api, task);
const asStart = (api: GenerationApi, task: GenerationTask) =>
  writeGenerationTask(api, task, { answer: "start" });

// @doc docs/reference/ai.md#xai-images
describe("xAI's images, xai.images", () => {
  const API = "xai.images";
  const ID = "e5b1b4d4-7b6a-4a0e-9c0d-7f3c7d8a1b2c";
  const base: GenerationRequest = { output: "image", model: "grok-imagine-image-2.0", prompt: "p" };

  test("generations and edits come back as they were", () => {
    for (const fixture of [
      F.xaiGeneration,
      F.xaiFullGeneration,
      F.xaiEdit,
      F.xaiMultiEdit,
      F.xaiDeferred,
    ]) {
      expect(writeGenerationRequest(API, readGenerationRequest(API, fixture))).toEqual(fixture);
    }
  });

  test("prompt, model, n, aspect_ratio, resolution, quality, and user read as common fields", () => {
    expect(readGenerationRequest(API, F.xaiFullGeneration)).toEqual({
      output: "image",
      model: "grok-imagine-image-2.0",
      prompt: "A futuristic city skyline at night",
      count: 4,
      aspectRatio: "19.5:9",
      resolution: "2k",
      quality: "low",
      userId: "user-42",
      extensions: {
        [API]: {
          response_format: "b64_json",
          storage_options: { filename: "skyline.jpg", expires_after: 86400 },
        },
      },
    });
    expect(readGenerationRequest(API, F.xaiDeferred).extensions).toEqual({
      [API]: { deferred: true },
    });
  });

  test("image and images read as references, each { url } or { file_id }", () => {
    expect(readGenerationRequest(API, F.xaiEdit).inputs).toEqual([
      {
        ...input(
          "image",
          "reference",
          url("https://docs.x.ai/assets/api-examples/images/style-realistic.png"),
        ),
        extensions: { [API]: { type: "image_url" } },
      },
    ]);
    expect(readGenerationRequest(API, F.xaiMultiEdit).inputs).toEqual([
      input("image", "reference", url("https://example.com/cat.jpg")),
      input("image", "reference", png),
      input("image", "reference", { type: "file", id: "file-8f2c1d", vendor: "xai" }),
    ]);
  });

  test("references go to /images/edits, one as image and several as images", () => {
    const one = writeGenerationRequest(API, {
      ...base,
      inputs: [input("image", "reference", png)],
    });
    expect(one).toEqual({
      method: "POST",
      prefix: "/v1",
      path: "/images/edits",
      body: {
        model: "grok-imagine-image-2.0",
        prompt: "p",
        image: { url: `data:image/png;base64,${F.PNG}` },
      },
    });
    const two = writeGenerationRequest(API, {
      ...base,
      inputs: [
        input("image", "reference", url("https://example.com/a.png")),
        input("image", "reference", { type: "file", id: "file-1", vendor: "xai" }),
      ],
    });
    expect(two.body?.images).toEqual([{ url: "https://example.com/a.png" }, { file_id: "file-1" }]);
    expect(writeGenerationRequest(API, base).path).toBe("/images/generations");
  });

  test("a list of one image is written as image", () => {
    const listed: AiHttpRequest = {
      method: "POST",
      path: "/images/edits",
      body: {
        model: "grok-imagine-image-2.0",
        prompt: "p",
        images: [{ url: "https://example.com/a.png" }],
      },
    };
    expect(writeGenerationRequest(API, readGenerationRequest(API, listed)).body).toEqual({
      model: "grok-imagine-image-2.0",
      prompt: "p",
      image: { url: "https://example.com/a.png" },
    });
  });

  test("an image it can't read is a vendor item, which goes back as it was", () => {
    const odd: AiHttpRequest = {
      method: "POST",
      prefix: "/v1",
      path: "/images/edits",
      body: {
        model: "m",
        prompt: "p",
        images: [{ image_url: "https://example.com/a.png" }, { url: "https://example.com/b.png" }],
      },
    };
    const form = readGenerationRequest(API, odd);
    expect(form.inputs?.[0]).toEqual({
      type: "vendor",
      api: API,
      value: { images: [{ image_url: "https://example.com/a.png" }] },
    });
    expect(writeGenerationRequest(API, form)).toEqual(odd);
  });

  test("answers that come at once come back as they were, as a start and as a poll", () => {
    for (const fixture of [F.xaiAnswer, F.xaiBase64Answer]) {
      const task = readGenerationTask(API, fixture);
      expect(asPoll(API, task)).toEqual(fixture);
      expect(asStart(API, task)).toEqual(fixture);
    }
  });

  test("an answer that comes at once is a task that succeeded, without an id", () => {
    expect(readGenerationTask(API, F.xaiAnswer)).toEqual({
      status: "succeeded",
      outputs: [
        {
          type: "image",
          media: url("https://imgen.x.ai/xai-imgen/xai-tmp-imgen-1.jpeg", "image/jpeg"),
        },
        {
          type: "image",
          media: url("https://imgen.x.ai/xai-imgen/xai-tmp-imgen-2.jpeg", "image/jpeg"),
        },
      ],
      usage: {
        inputTokens: 14,
        outputTokens: 2210,
        totalTokens: 2224,
        extensions: {
          [API]: {
            cost_in_usd_ticks: 800000000,
            input_tokens_details: { cached_tokens: 0, image_tokens: 0, text_tokens: 14 },
            output_tokens_details: { image_tokens: 2048, reasoning_tokens: 96, text_tokens: 66 },
          },
        },
      },
    });
    expect(readGenerationTask(API, F.xaiBase64Answer).outputs).toEqual([
      {
        type: "image",
        media: png,
        extensions: { [API]: { file_output: { file_id: "file-77aa", filename: "garden.png" } } },
      },
    ]);
  });

  test("deferred starts and polls come back as they were", () => {
    expect(asStart(API, readGenerationTask(API, F.xaiDeferredStart))).toEqual(F.xaiDeferredStart);
    expect(asStart(API, readGenerationTask(API, F.xaiDeferredId))).toEqual(F.xaiDeferredId);
    for (const fixture of [F.xaiPending, F.xaiDone, F.xaiFailed, F.xaiExpired]) {
      expect(asPoll(API, readGenerationTask(API, fixture))).toEqual(fixture);
    }
  });

  test("pending reads as running, done as succeeded, failed with its error, and expired as a timeout", () => {
    expect(readGenerationTask(API, F.xaiDeferredStart)).toEqual({ id: ID, status: "running" });
    expect(readGenerationTask(API, F.xaiDeferredId)).toEqual({ id: ID, status: "queued" });
    expect(readGenerationTask(API, F.xaiPending)).toEqual({ id: ID, status: "running" });
    expect(readGenerationTask(API, F.xaiDone)).toEqual({
      id: ID,
      status: "succeeded",
      outputs: [
        {
          type: "image",
          media: url("https://imgen.x.ai/xai-imgen/xai-tmp-imgen-3.jpeg", "image/jpeg"),
        },
      ],
      usage: { totalTokens: 0, extensions: { [API]: { image_cost: 2000000 } } },
    });
    expect(readGenerationTask(API, F.xaiFailed)).toEqual({
      id: ID,
      status: "failed",
      error: {
        message: "Image editing is not available for the selected model.",
        code: "failed_precondition",
        type: "invalid_request",
      },
    });
    expect(readGenerationTask(API, F.xaiExpired)).toEqual({
      id: ID,
      status: "failed",
      error: { message: "The task expired before it ended", type: "timeout", code: "expired" },
      extensions: { [API]: { status: "expired" } },
    });
  });

  test("a task that hasn't ended is pending, and a poll of one answers 202", () => {
    expect(asPoll(API, { id: "r-1", status: "queued" })).toEqual({
      status: 202,
      body: { request_id: "r-1", status: "pending" },
    });
    expect(asStart(API, { id: "r-1", status: "running" })).toEqual({
      status: 200,
      body: { request_id: "r-1", status: "pending" },
    });
  });

  test("status wins over a stale extension, and a status it doesn't know goes back as it was", () => {
    const expired = readGenerationTask(API, F.xaiExpired);
    expect(asPoll(API, { ...expired, status: "succeeded", error: undefined }).body).toEqual({
      request_id: ID,
      status: "done",
      data: [],
    });
    const throttled: AiHttpResponse = {
      status: 200,
      body: { request_id: ID, status: "throttled" },
    };
    const task = readGenerationTask(API, throttled);
    expect(task).toEqual({ id: ID, extensions: { [API]: { status: "throttled" } } });
    expect(asPoll(API, task)).toEqual(throttled);
  });

  test("an image without its mime_type takes the type its bytes show, and is written with it", () => {
    const bare: AiHttpResponse = { status: 200, body: { data: [{ b64_json: F.PNG }] } };
    const task = readGenerationTask(API, bare);
    expect(task.outputs).toEqual([{ type: "image", media: png }]);
    expect(asPoll(API, task)).toEqual({
      status: 200,
      body: { data: [{ b64_json: F.PNG, mime_type: "image/png" }] },
    });
  });

  test("only a deferred task has a poll, GET /images/{id}, and none has a cancel", () => {
    expect(pollGeneration(API, readGenerationTask(API, F.xaiAnswer))).toBeUndefined();
    expect(pollGeneration(API, readGenerationTask(API, F.xaiDeferredStart))).toEqual({
      method: "GET",
      prefix: "/v1",
      path: `/images/${ID}`,
    });
    expect(pollGeneration(API, { id: "a/b c", status: "running" })?.path).toBe("/images/a%2Fb%20c");
    expect(cancelGeneration(API, { id: "r-1", status: "queued" })).toBeUndefined();
  });

  // @doc docs/reference/ai.md#generation-what-fails-without-a-fallback
  test("what it has no field for fails, and settings drop, through the fallback", () => {
    const { code, items } = unmapped((fallback) =>
      writeGenerationRequest(
        API,
        {
          ...base,
          negativePrompt: "blur",
          width: 1024,
          height: 768,
          duration: 5,
          format: "image/png",
          background: "transparent",
          watermark: true,
          callbackUrl: "https://hooks.example.com/x",
          seed: 7,
          enhancePrompt: false,
        },
        { fallback },
      ),
    );
    expect(code).toBe("AI_UNMAPPED");
    expect(items).toEqual([
      "field negativePrompt fail",
      "field width fail",
      "field height fail",
      "field duration fail",
      "field format fail",
      "field background fail",
      "field watermark fail",
      "field callbackUrl fail",
      "field seed drop",
      "field enhancePrompt drop",
    ]);
    expect(
      writeGenerationRequest(API, {
        ...base,
        seed: 7,
        count: 1,
        background: "opaque",
        watermark: false,
      }).body,
    ).toEqual({ model: "grok-imagine-image-2.0", prompt: "p", n: 1 });
  });

  test("a video, an operation, a mask, a frame, another vendor's file, and its items fail", () => {
    for (const request of [
      { ...base, output: "video" },
      { ...base, operation: "edit" as const, inputs: [input("image", "reference", png)] },
      { ...base, inputs: [{ ...input("image", "mask", png), maskMode: "alpha" as const }] },
      { ...base, inputs: [input("image", "first_frame", png)] },
      {
        ...base,
        inputs: [input("image", "reference", { type: "file", id: "file-1", vendor: "openai" })],
      },
      {
        ...base,
        inputs: [{ type: "vendor" as const, api: "openai.images", value: { markup: {} } }],
      },
      { output: "image", prompt: "p" },
    ]) {
      expect(codeOf(() => writeGenerationRequest(API, request))).toBe("AI_UNMAPPED");
    }
  });

  test("a fallback's raw value takes the place of an input that has no equivalent", () => {
    const written = writeGenerationRequest(
      API,
      { ...base, inputs: [input("image", "mask", png)] },
      { fallback: () => ({ raw: { image: { url: "https://example.com/m.png" } } }) },
    );
    expect(written).toEqual({
      method: "POST",
      prefix: "/v1",
      path: "/images/edits",
      body: {
        model: "grok-imagine-image-2.0",
        prompt: "p",
        image: { url: "https://example.com/m.png" },
      },
    });
  });

  test("tasks it can't express fail, and details without a field drop", () => {
    expect(codeOf(() => asPoll(API, { id: "r-1", status: "cancelled" }))).toBe("AI_UNMAPPED");
    expect(codeOf(() => asPoll(API, { status: "running" }))).toBe("AI_UNMAPPED");
    expect(codeOf(() => asStart(API, { status: "failed", error: { message: "no" } }))).toBe(
      "AI_UNMAPPED",
    );
    expect(codeOf(() => asStart(API, { id: "r-1", status: "failed" }))).toBe("AI_UNMAPPED");
    const { code, items } = unmapped((fallback) =>
      writeGenerationTask(
        API,
        {
          status: "succeeded",
          model: "m",
          createdAt: 1,
          outputs: [
            { type: "text", text: "Here you go" },
            { type: "image", media: url("https://example.com/a.png"), width: 2, height: 2 },
            { type: "video", media: url("https://example.com/a.mp4") },
          ],
        },
        { fallback },
      ),
    );
    expect(code).toBe("AI_UNMAPPED");
    expect(items).toEqual([
      "item outputs[0] drop",
      "field outputs[1].width drop",
      "field outputs[1].height drop",
      "item outputs[2] fail",
      "field model drop",
      "field createdAt drop",
    ]);
  });

  test("a task that succeeded is answered at once to a start, its id dropped", () => {
    const done = readGenerationTask(API, F.xaiDone);
    const { code, items } = unmapped((fallback) =>
      writeGenerationTask(API, done, { answer: "start", fallback }),
    );
    expect(code).toBe("none");
    expect(items).toEqual(["field id drop"]);
    expect(asStart(API, done).body).toEqual({
      data: [{ url: "https://imgen.x.ai/xai-imgen/xai-tmp-imgen-3.jpeg", mime_type: "image/jpeg" }],
      usage: { total_tokens: 0, image_cost: 2000000 },
    });
  });

  test("an edit of OpenAI's Images API converts, with a fallback that turns its size into a ratio", () => {
    const edit: AiHttpRequest = {
      method: "POST",
      path: "/images/edits",
      body: {
        model: "grok-imagine-image-2.0",
        prompt: "Put the otter in a teacup",
        images: [
          { image_url: "https://example.com/otter.png" },
          { image_url: `data:image/png;base64,${F.PNG}` },
        ],
        n: 2,
        quality: "medium",
        size: "1536x1024",
        safety_identifier: "user-42",
        input_fidelity: "high",
      },
    };
    expect(codeOf(() => convertGenerationRequest("openai.images", API, edit))).toBe("AI_UNMAPPED");
    const seen: string[] = [];
    const written = convertGenerationRequest("openai.images", API, edit, {
      fallback: (item) => {
        seen.push(`${item.path} ${item.otherwise}`);
        if (item.path === "width") return { raw: { aspect_ratio: "3:2" } };
        return item.path === "height" ? "drop" : undefined;
      },
    });
    expect(written).toEqual({
      method: "POST",
      prefix: "/v1",
      path: "/images/edits",
      body: {
        model: "grok-imagine-image-2.0",
        prompt: "Put the otter in a teacup",
        images: [
          { url: "https://example.com/otter.png" },
          { url: `data:image/png;base64,${F.PNG}` },
        ],
        n: 2,
        quality: "medium",
        user: "user-42",
        aspect_ratio: "3:2",
      },
    });
    expect(seen).toEqual([
      "width fail",
      "height fail",
      'extensions["openai.images"].input_fidelity drop',
    ]);
  });
});

// @doc docs/reference/ai.md#xai-videos
describe("xAI's videos, xai.videos", () => {
  const API = "xai.videos";
  const ID = "a3d1008e-4544-40d4-d075-11527e794e4a";
  const base: GenerationRequest = { output: "video", model: "grok-imagine-video-1.5", prompt: "p" };
  const source = input("video", "source", url("https://example.com/v.mp4"));

  test("generations, edits, and extensions come back as they were", () => {
    for (const fixture of [
      F.xaiVideoGeneration,
      F.xaiVideoFrames,
      F.xaiVideoReferences,
      F.xaiVideoEdit,
      F.xaiVideoExtension,
    ]) {
      expect(writeGenerationRequest(API, readGenerationRequest(API, fixture))).toEqual(fixture);
    }
  });

  // xAI's reference and its SDK list no generate_audio, which stays in the extensions.
  // @decision .agents/decisions/261206_070557-ai-audio-by-model-and-wan-edits.md#xai
  test("the fields and frames of a generation read as the mapping says, and generate_audio stays as it came", () => {
    expect(readGenerationRequest(API, F.xaiVideoFrames)).toEqual({
      output: "video",
      model: "grok-imagine-video-1.5",
      prompt: "The flower blooms, then closes again",
      duration: 6,
      aspectRatio: "16:9",
      resolution: "1080p",
      userId: "user-42",
      inputs: [
        input("image", "first_frame", url("https://example.com/bud.jpg")),
        input("image", "last_frame", { type: "file", id: "file-closed-bud", vendor: "xai" }),
      ],
      extensions: {
        [API]: {
          keyframes: [{ image: { url: "https://example.com/bloom.jpg" }, timestamp_s: 3 }],
          generate_audio: false,
          output: { upload_url: "https://storage.example.com/bloom.mp4?sig=abc" },
        },
      },
    });
  });

  test("reference_images and reference_audios read as references, and a preset voice as a vendor item", () => {
    expect(readGenerationRequest(API, F.xaiVideoReferences).inputs).toEqual([
      input("image", "reference", url("https://example.com/hero.png")),
      input("image", "reference", { type: "file", id: "file-cafe", vendor: "xai" }),
      input("audio", "reference", wav),
      { type: "vendor", api: API, value: { reference_audios: [{ voice_id: "eve" }] } },
    ]);
  });

  test("an edit and an extension take their operation from the endpoint, and their source from video", () => {
    expect(readGenerationRequest(API, F.xaiVideoEdit)).toEqual({
      output: "video",
      operation: "edit",
      model: "grok-imagine-video",
      prompt: "Give the woman a silver necklace",
      inputs: [input("video", "source", url("https://example.com/portrait.mp4"))],
    });
    expect(readGenerationRequest(API, F.xaiVideoExtension)).toEqual({
      output: "video",
      operation: "extend",
      model: "grok-imagine-video",
      prompt: "The camera slowly zooms out to reveal the city skyline",
      duration: 6,
      inputs: [input("video", "source", url("https://example.com/video.mp4"))],
    });
  });

  test("a source goes to /videos/edits, or with extend to /videos/extensions, and an operation needs one", () => {
    expect(writeGenerationRequest(API, base).path).toBe("/videos/generations");
    expect(writeGenerationRequest(API, { ...base, inputs: [source] }).path).toBe("/videos/edits");
    expect(writeGenerationRequest(API, { ...base, operation: "edit", inputs: [source] }).path).toBe(
      "/videos/edits",
    );
    const extension = writeGenerationRequest(API, {
      ...base,
      operation: "extend",
      duration: 4,
      inputs: [source],
    });
    expect(extension).toEqual({
      method: "POST",
      prefix: "/v1",
      path: "/videos/extensions",
      body: {
        model: "grok-imagine-video-1.5",
        prompt: "p",
        duration: 4,
        video: { url: "https://example.com/v.mp4" },
      },
    });
    expect(codeOf(() => writeGenerationRequest(API, { ...base, operation: "extend" }))).toBe(
      "AI_UNMAPPED",
    );
  });

  // xAI's reference of its videos and its SDK, @grok/sdk 0.2.13, list no field of audio on any of
  // the three endpoints.
  // @doc docs/reference/ai.md#generation-what-fails-without-a-fallback
  // @decision .agents/decisions/261206_070557-ai-audio-by-model-and-wan-edits.md#xai
  test("audio fails on each video endpoint, a fallback that drops it writes no field, and generate_audio in a body goes back as it came", () => {
    const source = input("video", "source", url("https://example.com/a.mp4"));
    const base: GenerationRequest = { output: "video", model: "grok-imagine-video", prompt: "p" };
    for (const request of [
      { ...base, audio: true },
      { ...base, audio: false, inputs: [source] },
      { ...base, audio: true, inputs: [source], operation: "extend" as const },
    ]) {
      expect(unmapped((fallback) => writeGenerationRequest(API, request, { fallback }))).toEqual({
        code: "AI_UNMAPPED",
        items: ["field audio fail"],
      });
      const dropped = writeGenerationRequest(API, request, { fallback: () => "drop" });
      expect(dropped.body).not.toHaveProperty("generate_audio");
    }
    for (const path of ["/videos/generations", "/videos/edits", "/videos/extensions"]) {
      const video =
        path === "/videos/generations" ? {} : { video: { url: "https://example.com/a.mp4" } };
      const http: AiHttpRequest = {
        method: "POST",
        prefix: "/v1",
        path,
        body: { model: "grok-imagine-video", prompt: "p", ...video, generate_audio: true },
      };
      const form = readGenerationRequest(API, http);
      expect(form.audio).toBeUndefined();
      expect(form.extensions).toEqual({ [API]: { generate_audio: true } });
      expect(writeGenerationRequest(API, form)).toEqual(http);
    }
  });

  // xAI's reference lists no auto among the aspect ratios of its videos, which are 16:9 without one.
  // @decision .agents/decisions/261205_223626-ai-mappings-after-the-vendor-check.md#xai
  // @doc docs/reference/ai.md#generation-what-fails-without-a-fallback
  test("aspectRatio auto fails, since xAI's videos have no auto, and a literal auto stays as it came", () => {
    expect(
      unmapped((fallback) =>
        writeGenerationRequest(API, { ...base, aspectRatio: "auto" }, { fallback }),
      ),
    ).toEqual({ code: "AI_UNMAPPED", items: ["field aspectRatio fail"] });
    const replaced = writeGenerationRequest(
      API,
      { ...base, aspectRatio: "auto" },
      { fallback: () => ({ replace: "16:9" }) },
    );
    expect(replaced.body).toEqual({
      model: "grok-imagine-video-1.5",
      prompt: "p",
      aspect_ratio: "16:9",
    });
    const literal: AiHttpRequest = {
      method: "POST",
      prefix: "/v1",
      path: "/videos/generations",
      body: { model: "grok-imagine-video-1.5", prompt: "p", aspect_ratio: "auto" },
    };
    const read = readGenerationRequest(API, literal);
    expect(read).toEqual({
      output: "video",
      model: "grok-imagine-video-1.5",
      prompt: "p",
      extensions: { [API]: { aspect_ratio: "auto" } },
    });
    expect(writeGenerationRequest(API, read)).toEqual(literal);
    // Seedance's adaptive reads as auto, which has no equivalent here.
    const seedance: AiHttpRequest = {
      method: "POST",
      path: "/contents/generations/tasks",
      body: {
        model: "dreamina-seedance-2-5-260628",
        content: [{ type: "text", text: "A lighthouse at dusk" }],
        ratio: "adaptive",
      },
    };
    expect(
      unmapped((fallback) => convertGenerationRequest("ark.videos", API, seedance, { fallback })),
    ).toEqual({ code: "AI_UNMAPPED", items: ["field aspectRatio fail"] });
  });

  // xAI's reference lists model, prompt, user, and video for /videos/edits, and no duration,
  // aspect_ratio, resolution, generate_audio, frames, or references.
  // @decision .agents/decisions/261205_223626-ai-mappings-after-the-vendor-check.md#xai
  // @doc docs/reference/ai.md#generation-what-fails-without-a-fallback
  test("an edit takes its prompt, model, source, and user, and its duration, ratio, resolution, audio, frames, and references fail", () => {
    const edit: GenerationRequest = {
      ...base,
      operation: "edit",
      duration: 6,
      aspectRatio: "16:9",
      resolution: "720p",
      audio: true,
      userId: "user-42",
      inputs: [
        source,
        input("image", "first_frame", url("https://example.com/f.png")),
        input("image", "last_frame", url("https://example.com/l.png")),
        input("image", "reference", url("https://example.com/r.png")),
        input("audio", "reference", wav),
      ],
    };
    expect(unmapped((fallback) => writeGenerationRequest(API, edit, { fallback }))).toEqual({
      code: "AI_UNMAPPED",
      items: [
        "item inputs[1] fail",
        "item inputs[2] fail",
        "item inputs[3] fail",
        "item inputs[4] fail",
        "field aspectRatio fail",
        "field resolution fail",
        "field duration fail",
        "field audio fail",
      ],
    });
    expect(writeGenerationRequest(API, edit, { fallback: () => "drop" })).toEqual({
      method: "POST",
      prefix: "/v1",
      path: "/videos/edits",
      body: {
        model: "grok-imagine-video-1.5",
        prompt: "p",
        user: "user-42",
        video: { url: "https://example.com/v.mp4" },
      },
    });
  });

  // xAI's reference lists model, prompt, video, and duration, the seconds that it adds, for
  // /videos/extensions, and no user, aspect_ratio, resolution, generate_audio, frames, or
  // references.
  // @decision .agents/decisions/261205_223626-ai-mappings-after-the-vendor-check.md#xai
  test("an extension takes its prompt, model, source, and duration, its ratio, resolution, audio, frames, and references fail, and its user drops", () => {
    const extension: GenerationRequest = {
      ...base,
      operation: "extend",
      duration: 4,
      aspectRatio: "16:9",
      resolution: "720p",
      audio: false,
      userId: "user-42",
      inputs: [source, input("image", "reference", url("https://example.com/r.png"))],
    };
    expect(unmapped((fallback) => writeGenerationRequest(API, extension, { fallback }))).toEqual({
      code: "AI_UNMAPPED",
      items: [
        "item inputs[1] fail",
        "field aspectRatio fail",
        "field resolution fail",
        "field audio fail",
        "field userId drop",
      ],
    });
    const added = { ...base, operation: "extend" as const, duration: 4, userId: "user-42" };
    expect(writeGenerationRequest(API, { ...added, inputs: [source] })).toEqual({
      method: "POST",
      prefix: "/v1",
      path: "/videos/extensions",
      body: {
        model: "grok-imagine-video-1.5",
        prompt: "p",
        duration: 4,
        video: { url: "https://example.com/v.mp4" },
      },
    });
    // An extension of Seedance converts without what xAI's extensions don't take.
    const seedance: AiHttpRequest = {
      method: "POST",
      path: "/contents/generations/tasks",
      body: {
        model: "dreamina-seedance-2-5-260628",
        content: [
          { type: "text", text: "Extend Video 1 forward: the train leaves the station at dusk" },
          {
            type: "video_url",
            video_url: { url: "https://example.com/train.mp4" },
            role: "reference_video",
          },
          {
            type: "image_url",
            image_url: { url: "https://example.com/station.png" },
            role: "reference_image",
          },
        ],
        omni_reference_task_type: "extend",
        resolution: "1080p",
        ratio: "16:9",
        duration: 8,
        safety_identifier: "user-42",
      },
    };
    const seen: string[] = [];
    const written = convertGenerationRequest("ark.videos", API, seedance, {
      fallback: (item) => {
        seen.push(`${item.kind} ${item.path} ${item.otherwise}`);
        return "drop";
      },
    });
    expect(written).toEqual({
      method: "POST",
      prefix: "/v1",
      path: "/videos/extensions",
      body: {
        model: "dreamina-seedance-2-5-260628",
        prompt: "Extend Video 1 forward: the train leaves the station at dusk",
        duration: 8,
        video: { url: "https://example.com/train.mp4" },
      },
    });
    expect(seen).toEqual([
      "item inputs[1] fail",
      "field aspectRatio fail",
      "field resolution fail",
      "field userId drop",
    ]);
  });

  test("starts and polls come back as they were", () => {
    expect(asStart(API, readGenerationTask(API, F.xaiVideoStart))).toEqual(F.xaiVideoStart);
    for (const fixture of [
      F.xaiVideoPending,
      F.xaiVideoDone,
      F.xaiVideoDoneFull,
      F.xaiVideoFailed,
      F.xaiVideoExpired,
      F.xaiVideoWithheld,
    ]) {
      expect(asPoll(API, readGenerationTask(API, fixture))).toEqual(fixture);
    }
  });

  test("statuses, progress from 0 to 100, the video with its duration, usage, and the error read as the mapping says", () => {
    expect(readGenerationTask(API, F.xaiVideoStart)).toEqual({ id: ID, status: "queued" });
    expect(readGenerationTask(API, F.xaiVideoPending)).toEqual({
      status: "running",
      progress: 0.45,
      model: "grok-imagine-video-1.5",
    });
    expect(readGenerationTask(API, F.xaiVideoDone)).toEqual({
      status: "succeeded",
      model: "grok-imagine-video",
      outputs: [
        {
          type: "video",
          media: url(`https://vidgen.x.ai/xai-vidgen-bucket/xai-video-${ID}.mp4`),
          duration: 6,
          extensions: { [API]: { respect_moderation: true } },
        },
      ],
    });
    expect(readGenerationTask(API, F.xaiVideoDoneFull).usage).toEqual({
      inputTokens: 21,
      outputTokens: 0,
      totalTokens: 21,
      extensions: { [API]: { cost_in_usd_ticks: 6400000000 } },
    });
    expect(readGenerationTask(API, F.xaiVideoFailed)).toEqual({
      status: "failed",
      error: {
        message: "Prompt cannot be empty. Please provide a prompt.",
        code: "invalid_argument",
        type: "invalid_request",
      },
    });
    expect(readGenerationTask(API, F.xaiVideoExpired)).toEqual({
      status: "failed",
      error: { message: "The task expired before it ended", type: "timeout", code: "expired" },
      extensions: { [API]: { status: "expired" } },
    });
  });

  test("a poll's 202 without a body reads as running, as xAI's SDK reads it as pending", () => {
    for (const body of [undefined, null, "", new Uint8Array(0)]) {
      expect(readGenerationTask(API, { status: 202, body })).toEqual({ status: "running" });
    }
    // An answer of 200 still needs its body.
    expect(codeOf(() => readGenerationTask(API, { status: 200, body: null }))).toBe("AI_INVALID");
  });

  test("a video that xAI's moderation withheld fails with content_filter", () => {
    expect(readGenerationTask(API, F.xaiVideoWithheld)).toEqual({
      status: "failed",
      progress: 1,
      model: "grok-imagine-video-1.5",
      error: { message: "xAI's moderation withheld the video", type: "content_filter" },
      extensions: {
        [API]: { status: "done", video: { url: "", duration: 8, respect_moderation: false } },
      },
    });
  });

  test("status wins over a stale extension, and the vendor's own error code goes back", () => {
    const expired = readGenerationTask(API, F.xaiVideoExpired);
    expect(asPoll(API, { ...expired, status: "running", error: undefined }).body).toEqual({
      status: "pending",
    });
    const coded: AiHttpResponse = {
      status: 200,
      body: { status: "expired", error: { code: "internal_error", message: "Timed out" } },
    };
    const task = readGenerationTask(API, coded);
    expect(task.error).toEqual({
      message: "Timed out",
      type: "timeout",
      code: "expired",
      extensions: { [API]: { code: "internal_error" } },
    });
    expect(asPoll(API, task)).toEqual(coded);
  });

  test("a poll is GET /videos/{id}, which a task without its id can't make, and there is no cancel", () => {
    expect(pollGeneration(API, readGenerationTask(API, F.xaiVideoStart))).toEqual({
      method: "GET",
      prefix: "/v1",
      path: `/videos/${ID}`,
    });
    expect(codeOf(() => pollGeneration(API, { status: "running" }))).toBe("AI_INVALID");
    expect(cancelGeneration(API, { id: ID, status: "queued" })).toBeUndefined();
  });

  test("what it has no field for fails, and settings drop, through the fallback", () => {
    const { code, items } = unmapped((fallback) =>
      writeGenerationRequest(
        API,
        {
          ...base,
          negativePrompt: "x",
          count: 2,
          width: 1280,
          height: 720,
          format: "video/mp4",
          watermark: true,
          callbackUrl: "https://hooks.example.com/x",
          seed: 3,
          quality: "high",
          enhancePrompt: true,
        },
        { fallback },
      ),
    );
    expect(code).toBe("AI_UNMAPPED");
    expect(items).toEqual([
      "field negativePrompt fail",
      "field count fail",
      "field width fail",
      "field height fail",
      "field format fail",
      "field watermark fail",
      "field callbackUrl fail",
      "field seed drop",
      "field quality drop",
      "field enhancePrompt drop",
    ]);
    const frame = input("image", "first_frame", url("https://example.com/f.png"));
    const inputs = unmapped((fallback) =>
      writeGenerationRequest(
        API,
        {
          ...base,
          inputs: [
            frame,
            frame,
            input("image", "mask", png),
            input("video", "reference", url("https://example.com/r.mp4")),
            input("image", "style", png),
          ],
        },
        { fallback },
      ),
    );
    expect(inputs.items).toEqual([
      "item inputs[1] fail",
      "item inputs[2] fail",
      "item inputs[3] fail",
      "item inputs[4] fail",
    ]);
  });

  test("tasks it can't express fail: an image, a second video, bytes, a cancel, and a start that ended", () => {
    const video = { type: "video" as const, media: url("https://example.com/v.mp4") };
    const { code, items } = unmapped((fallback) =>
      writeGenerationTask(
        API,
        {
          id: ID,
          status: "succeeded",
          createdAt: 1,
          outputs: [
            video,
            video,
            { type: "image", media: url("https://example.com/f.png") },
            {
              type: "video",
              media: { type: "data", data: new Uint8Array([1]), mediaType: "video/mp4" },
            },
            { type: "text", text: "Here it is" },
          ],
        },
        { fallback },
      ),
    );
    expect(code).toBe("AI_UNMAPPED");
    expect(items).toEqual([
      "field id drop",
      "item outputs[1] fail",
      "item outputs[2] fail",
      "item outputs[3] fail",
      "item outputs[4] drop",
      "field createdAt drop",
    ]);
    expect(codeOf(() => asPoll(API, { status: "cancelled" }))).toBe("AI_UNMAPPED");
    expect(codeOf(() => asPoll(API, {}))).toBe("AI_UNMAPPED");
    expect(codeOf(() => asStart(API, { status: "queued" }))).toBe("AI_UNMAPPED");
    expect(codeOf(() => asStart(API, { id: ID, status: "succeeded" }))).toBe("AI_UNMAPPED");
    expect(asStart(API, { id: ID, status: "running" })).toEqual({
      status: 200,
      body: { request_id: ID },
    });
  });

  // xAI's videos have no field of audio, so Seedance's generate_audio fails there, unless a
  // fallback drops it.
  // @decision .agents/decisions/261206_070557-ai-audio-by-model-and-wan-edits.md#xai
  test("a request of Seedance converts, its settings dropped and its frames as xAI's", () => {
    const seedance: AiHttpRequest = {
      method: "POST",
      path: "/contents/generations/tasks",
      body: {
        model: "dreamina-seedance-2-5-260628",
        content: [
          { type: "text", text: "The bud opens into a flower" },
          {
            type: "image_url",
            image_url: { url: "https://example.com/bud.jpg" },
            role: "first_frame",
          },
          {
            type: "image_url",
            image_url: { url: `data:image/png;base64,${F.PNG}` },
            role: "last_frame",
          },
        ],
        resolution: "720p",
        ratio: "16:9",
        duration: 5,
        generate_audio: true,
        watermark: false,
        seed: 11,
        safety_identifier: "user-42",
        return_last_frame: true,
      },
    };
    const seen: string[] = [];
    const written = convertGenerationRequest("ark.videos", API, seedance, {
      fallback: (item) => {
        seen.push(`${item.path} ${item.otherwise}`);
        return item.path === "audio" ? "drop" : undefined;
      },
    });
    expect(written).toEqual({
      method: "POST",
      prefix: "/v1",
      path: "/videos/generations",
      body: {
        model: "dreamina-seedance-2-5-260628",
        prompt: "The bud opens into a flower",
        image: { url: "https://example.com/bud.jpg" },
        last_frame: { url: `data:image/png;base64,${F.PNG}` },
        resolution: "720p",
        aspect_ratio: "16:9",
        duration: 5,
        user: "user-42",
      },
    });
    expect(seen).toEqual([
      "audio fail",
      "seed drop",
      'extensions["ark.videos"].return_last_frame drop',
    ]);
    // Seedance's watermark is on by default in its examples, and xAI has no field for it.
    expect(codeOf(() => convertGenerationRequest("ark.videos", API, F.seedanceFirstFrame))).toBe(
      "AI_UNMAPPED",
    );
  });

  // xAI's reference lists no aspect_ratio for /videos/edits, and its videos have no auto.
  // @decision .agents/decisions/261205_223626-ai-mappings-after-the-vendor-check.md#xai
  test("an edit of Seedance converts to xAI's edit of its source, without its ratio", () => {
    const seen: string[] = [];
    const written = convertGenerationRequest("ark.videos", API, F.seedanceEdit, {
      fallback: (item) => {
        seen.push(`${item.kind} ${item.path} ${item.otherwise}`);
        return "drop";
      },
    });
    expect(written).toEqual({
      method: "POST",
      prefix: "/v1",
      path: "/videos/edits",
      body: {
        model: "dreamina-seedance-2-5-260628",
        prompt: "Replace the red car in Video 1 with a blue bicycle",
        video: { url: "https://example.com/street.mp4" },
      },
    });
    expect(seen).toEqual([
      "field aspectRatio fail",
      'extension extensions["ark.videos"].duration drop',
    ]);
  });

  test("a task of Seedance converts to a poll, its video passing xAI's moderation", () => {
    const written = convertGenerationTask("ark.videos", API, F.seedanceSucceeded, {
      fallback: () => "drop",
    });
    expect(written).toEqual({
      status: 200,
      body: {
        status: "done",
        model: "dreamina-seedance-2-5-260628",
        video: {
          url: "https://ark-content-generation-ap-southeast-1.tos-ap-southeast-1.volces.com/****",
          duration: 5,
          respect_moderation: true,
        },
        usage: { output_tokens: 246840, total_tokens: 246840 },
      },
    });
  });
});

// @doc docs/reference/ai.md#seedream
describe("Seedream, ark.images", () => {
  const API = "ark.images";
  const base: GenerationRequest = {
    output: "image",
    model: "dola-seedream-5-5-261028",
    prompt: "p",
  };

  test("requests come back as they were", () => {
    for (const fixture of [F.seedreamTier, F.seedreamPixels, F.seedreamSequential]) {
      expect(writeGenerationRequest(API, readGenerationRequest(API, fixture))).toEqual(fixture);
    }
  });

  test("size holds a tier or WxH, and the other fields read as the mapping says", () => {
    expect(readGenerationRequest(API, F.seedreamTier)).toEqual({
      output: "image",
      model: "doubao-seedream-5-5-261028",
      prompt: F.seedreamTier.body?.prompt as string,
      resolution: "2k",
      format: "image/jpeg",
      watermark: true,
      inputs: [
        input(
          "image",
          "reference",
          url(
            "https://arkdocs.tos-cn-beijing.volces.com/images/image-generation/seedream_50_pro_layer_input.png",
          ),
        ),
      ],
      extensions: { [API]: { layer_decomposition: true, response_format: "url" } },
    });
    expect(readGenerationRequest(API, F.seedreamPixels)).toEqual({
      output: "image",
      model: "dola-seedream-5-5-261028",
      prompt: "Put the product from Image 1 on the table from Image 2",
      width: 2880,
      height: 1440,
      format: "image/png",
      background: "transparent",
      watermark: false,
      userId: "user-42",
      inputs: [
        input("image", "reference", url("https://example.com/product.png")),
        input("image", "reference", png),
      ],
      extensions: {
        [API]: { response_format: "b64_json", optimize_prompt_options: { mode: "standard" } },
      },
    });
  });

  test("a tier is written in Seedream's case, one image as a string, and dimensions leave no place for a tier", () => {
    expect(
      writeGenerationRequest(API, {
        ...base,
        resolution: "1.5k",
        inputs: [input("image", "reference", url("https://example.com/a.png"))],
      }).body,
    ).toEqual({
      model: "dola-seedream-5-5-261028",
      prompt: "p",
      size: "1.5K",
      image: "https://example.com/a.png",
    });
    const both: GenerationRequest = { ...base, width: 2048, height: 2048, resolution: "2k" };
    const { code, items } = unmapped((fallback) => writeGenerationRequest(API, both, { fallback }));
    expect(code).toBe("AI_UNMAPPED");
    expect(items).toEqual(["field resolution fail"]);
    expect(writeGenerationRequest(API, both, { fallback: () => "drop" }).body).toEqual({
      model: "dola-seedream-5-5-261028",
      prompt: "p",
      size: "2048x2048",
    });
  });

  test("a list of one image is written as a string", () => {
    const listed: AiHttpRequest = {
      method: "POST",
      path: "/images/generations",
      body: { model: "m", prompt: "p", image: ["https://example.com/a.png"] },
    };
    expect(writeGenerationRequest(API, readGenerationRequest(API, listed)).body).toEqual({
      model: "m",
      prompt: "p",
      image: "https://example.com/a.png",
    });
  });

  test("answers come back as they were", () => {
    for (const fixture of [F.seedreamLayers, F.seedreamSequentialAnswer, F.seedreamFailed]) {
      expect(asPoll(API, readGenerationTask(API, fixture))).toEqual(fixture);
      expect(asStart(API, readGenerationTask(API, fixture))).toEqual(fixture);
    }
  });

  test("an answer is a task that succeeded: created, images with their size, and usage", () => {
    const task = readGenerationTask(API, F.seedreamLayers);
    expect(task.status).toBe("succeeded");
    expect(task.id).toBeUndefined();
    expect(task.model).toBe("doubao-seedream-5-5-261028");
    expect(task.createdAt).toBe(1784696685);
    expect(task.outputs?.[0]).toEqual({
      type: "image",
      media: url("https://..."),
      width: 2048,
      height: 2048,
      extensions: { [API]: { output_format: "jpeg", z_index: 0 } },
    });
    expect(task.usage).toEqual({
      outputTokens: 23107,
      totalTokens: 23107,
      extensions: { [API]: { input_images: 1, generated_images: 8 } },
    });
  });

  test("an image that failed alone is a vendor item, and a top-level error without images fails the task", () => {
    const sequential = readGenerationTask(API, F.seedreamSequentialAnswer);
    expect(sequential.status).toBe("succeeded");
    expect(sequential.outputs).toEqual([
      {
        type: "image",
        media: url("https://ark-content.example.com/fox-1.png"),
        width: 2496,
        height: 1664,
      },
      {
        type: "vendor",
        api: API,
        value: {
          error: {
            code: "OutputImageSensitiveContentDetected",
            message:
              "The request failed because the output image may contain sensitive information.",
          },
        },
      },
      { type: "image", media: png, width: 2496, height: 1664 },
    ]);
    expect(readGenerationTask(API, F.seedreamFailed)).toEqual({
      status: "failed",
      model: "dola-seedream-5-5-261028",
      createdAt: 1784696700,
      error: {
        message: "The request failed because the output image may contain sensitive information.",
        code: "OutputImageSensitiveContentDetected",
        type: "content_filter",
      },
    });
  });

  test("it answers at once, so it has no poll and no cancel", () => {
    const task = readGenerationTask(API, F.seedreamLayers);
    expect(pollGeneration(API, task)).toBeUndefined();
    expect(cancelGeneration(API, task)).toBeUndefined();
  });

  test("what it has no field for fails, and settings drop, through the fallback", () => {
    const { code, items } = unmapped((fallback) =>
      writeGenerationRequest(
        API,
        {
          ...base,
          negativePrompt: "x",
          count: 3,
          aspectRatio: "16:9",
          format: "image/webp",
          seed: 1,
          quality: "high",
          enhancePrompt: true,
          inputs: [
            input("image", "mask", png),
            input("image", "reference", { type: "file", id: "asset-1", vendor: "ark" }),
          ],
        },
        { fallback },
      ),
    );
    expect(code).toBe("AI_UNMAPPED");
    expect(items).toEqual([
      "field format fail",
      "item inputs[0] fail",
      "item inputs[1] fail",
      "field negativePrompt fail",
      "field count fail",
      "field aspectRatio fail",
      "field seed drop",
      "field quality drop",
      "field enhancePrompt drop",
    ]);
  });

  test("tasks it can't express fail: one that hasn't ended, a failure without its error, images in a failure, and a video", () => {
    expect(codeOf(() => asPoll(API, { status: "queued" }))).toBe("AI_UNMAPPED");
    expect(codeOf(() => asPoll(API, { status: "failed" }))).toBe("AI_UNMAPPED");
    expect(
      codeOf(() =>
        asPoll(API, {
          status: "failed",
          error: { message: "no" },
          outputs: [{ type: "image", media: url("https://example.com/a.png") }],
        }),
      ),
    ).toBe("AI_UNMAPPED");
    expect(
      codeOf(() =>
        asPoll(API, {
          status: "succeeded",
          outputs: [{ type: "video", media: url("https://example.com/a.mp4") }],
        }),
      ),
    ).toBe("AI_UNMAPPED");
    const before = Math.floor(Date.now() / 1000);
    const written = asPoll(API, {
      status: "succeeded",
      outputs: [{ type: "image", media: png, width: 1, height: 1 }],
    });
    const body = written.body as Record<string, unknown>;
    expect(body.data).toEqual([{ b64_json: F.PNG, size: "1x1" }]);
    expect(body.created as number).toBeGreaterThanOrEqual(before);
  });
});

// @doc docs/reference/ai.md#seedance
describe("Seedance, ark.videos", () => {
  const API = "ark.videos";
  const ID = "cgt-20261128093015-7xq2z";
  const base: GenerationRequest = {
    output: "video",
    model: "dreamina-seedance-2-5-260628",
    prompt: "p",
  };

  test("requests come back as they were, an image without a role as a first frame", () => {
    for (const fixture of [
      F.seedanceFrames,
      F.seedanceReferences,
      F.seedanceExtend,
      F.seedanceEdit,
      F.seedanceDraft,
    ]) {
      expect(writeGenerationRequest(API, readGenerationRequest(API, fixture))).toEqual(fixture);
    }
    const normalized = structuredClone(F.seedanceFirstFrame);
    const content = normalized.body?.content as Record<string, unknown>[];
    (content[1] as Record<string, unknown>).role = "first_frame";
    expect(writeGenerationRequest(API, readGenerationRequest(API, F.seedanceFirstFrame))).toEqual(
      normalized,
    );
  });

  test("content reads as the prompt and inputs with roles, and adaptive as auto", () => {
    expect(readGenerationRequest(API, F.seedanceFirstFrame)).toEqual({
      output: "video",
      model: "dreamina-seedance-2-5-260628",
      prompt: ((F.seedanceFirstFrame.body?.content ?? []) as { text: string }[])[0]?.text,
      inputs: [
        input(
          "image",
          "first_frame",
          url(
            "https://arkdocs-en.tos-ap-southeast-1.volces.com/images/video-generation/i2v_foxrgirl.png",
          ),
        ),
      ],
      audio: true,
      aspectRatio: "auto",
      duration: 5,
      watermark: true,
    });
    expect(
      readGenerationRequest(API, F.seedanceFrames).inputs?.map(
        (item) => (item as GenerationInput).role,
      ),
    ).toEqual(["first_frame", "last_frame"]);
    expect(readGenerationRequest(API, F.seedanceReferences).inputs).toEqual([
      input(
        "image",
        "reference",
        url(
          "https://arkdocs-en.tos-ap-southeast-1.volces.com/images/video-generation/r2v_tea_pic1.jpg",
        ),
      ),
      input(
        "image",
        "reference",
        url(
          "https://arkdocs-en.tos-ap-southeast-1.volces.com/images/video-generation/r2v_tea_pic2.jpg",
        ),
      ),
      input(
        "video",
        "reference",
        url(
          "https://arkdocs-en.tos-ap-southeast-1.volces.com/videos/video-generation/r2v_tea_video1.mp4",
        ),
      ),
      input(
        "audio",
        "reference",
        url(
          "https://arkdocs-en.tos-ap-southeast-1.volces.com/audio/video-generation/r2v_tea_audio1.mp3",
        ),
      ),
    ]);
  });

  test("every field of the mapping reads as it says; an asset is a file of Ark, and the video an extension extends its source", () => {
    expect(readGenerationRequest(API, F.seedanceExtend)).toEqual({
      output: "video",
      model: "dreamina-seedance-2-5-260628",
      prompt: "Extend Video 1 forward: the train leaves the station at dusk",
      operation: "extend",
      inputs: [
        input("video", "source", { type: "file", id: "asset-20261128-train", vendor: "ark" }),
        input("image", "reference", png),
        input("audio", "reference", wav),
      ],
      resolution: "1080p",
      aspectRatio: "auto",
      duration: 8,
      seed: 11,
      audio: false,
      watermark: false,
      format: "video/quicktime",
      callbackUrl: "https://hooks.example.com/seedance",
      userId: "user-42",
      extensions: {
        [API]: { return_last_frame: true, execution_expires_after: 3600, priority: 5 },
      },
    });
    expect(readGenerationRequest(API, F.seedanceEdit)).toEqual({
      output: "video",
      model: "dreamina-seedance-2-5-260628",
      prompt: "Replace the red car in Video 1 with a blue bicycle",
      operation: "edit",
      inputs: [input("video", "source", url("https://example.com/street.mp4"))],
      aspectRatio: "auto",
      extensions: { [API]: { duration: -1 } },
    });
    expect(readGenerationRequest(API, F.seedanceDraft).inputs).toEqual([
      {
        type: "vendor",
        api: API,
        value: { type: "draft_task", draft_task: { id: "cgt-20261127-draft" } },
      },
    ]);
  });

  test("a task type that lets the model decide stays in the extensions, and its videos are references", () => {
    const auto: AiHttpRequest = {
      method: "POST",
      prefix: "/v3",
      path: "/contents/generations/tasks",
      body: {
        model: "m",
        content: [
          {
            type: "video_url",
            video_url: { url: "https://example.com/a.mp4" },
            role: "reference_video",
          },
        ],
        omni_reference_task_type: "reference",
      },
    };
    const form = readGenerationRequest(API, auto);
    expect(form.operation).toBeUndefined();
    expect(form.inputs).toEqual([input("video", "reference", url("https://example.com/a.mp4"))]);
    expect(form.extensions).toEqual({ [API]: { omni_reference_task_type: "reference" } });
    expect(writeGenerationRequest(API, form)).toEqual(auto);
  });

  test("the prompt is written first, auto as adaptive, and the form's roles as Seedance's", () => {
    const written = writeGenerationRequest(API, {
      ...base,
      aspectRatio: "auto",
      resolution: "720P",
      inputs: [
        input("image", "reference", url("https://example.com/r.png")),
        input("image", "first_frame", { type: "file", id: "asset-1", vendor: "ark" }),
        input("image", "last_frame", png),
        input("video", "source", url("https://example.com/s.mp4")),
        input("audio", "reference", wav),
      ],
    });
    expect(written).toEqual({
      method: "POST",
      prefix: "/v3",
      path: "/contents/generations/tasks",
      body: {
        model: "dreamina-seedance-2-5-260628",
        content: [
          { type: "text", text: "p" },
          {
            type: "image_url",
            image_url: { url: "https://example.com/r.png" },
            role: "reference_image",
          },
          { type: "image_url", image_url: { url: "asset://asset-1" }, role: "first_frame" },
          {
            type: "image_url",
            image_url: { url: `data:image/png;base64,${F.PNG}` },
            role: "last_frame",
          },
          {
            type: "video_url",
            video_url: { url: "https://example.com/s.mp4" },
            role: "reference_video",
          },
          {
            type: "audio_url",
            audio_url: { url: `data:audio/wav;base64,${F.WAV}` },
            role: "reference_audio",
          },
        ],
        ratio: "adaptive",
        resolution: "720p",
      },
    });
  });

  test("what it has no field for fails, and settings drop, through the fallback", () => {
    const { code, items } = unmapped((fallback) =>
      writeGenerationRequest(
        API,
        {
          ...base,
          negativePrompt: "x",
          count: 2,
          width: 1280,
          height: 720,
          format: "image/png",
          background: "transparent",
          quality: "high",
          enhancePrompt: true,
          inputs: [
            input("image", "mask", png),
            input("image", "style", png),
            input("image", "source", png),
            input("video", "reference", {
              type: "data",
              data: new Uint8Array([0]),
              mediaType: "video/mp4",
            }),
            input("video", "reference", { type: "file", id: "file-1", vendor: "xai" }),
            { type: "vendor", api: "kling.videos", value: { type: "element" } },
          ],
        },
        { fallback },
      ),
    );
    expect(code).toBe("AI_UNMAPPED");
    expect(items).toEqual([
      "item inputs[0] fail",
      "item inputs[1] fail",
      "item inputs[2] fail",
      "item inputs[3] fail",
      "item inputs[4] fail",
      "item inputs[5] fail",
      "field format fail",
      "field negativePrompt fail",
      "field count fail",
      "field width fail",
      "field height fail",
      "field background fail",
      "field quality drop",
      "field enhancePrompt drop",
    ]);
    expect(codeOf(() => writeGenerationRequest(API, { output: "video", prompt: "p" }))).toBe(
      "AI_UNMAPPED",
    );
    expect(codeOf(() => writeGenerationRequest(API, { ...base, output: "image" }))).toBe(
      "AI_UNMAPPED",
    );
  });

  test("starts and polls come back as they were", () => {
    expect(asStart(API, readGenerationTask(API, F.seedanceStart))).toEqual(F.seedanceStart);
    for (const fixture of [
      F.seedanceQueued,
      F.seedanceRunning,
      F.seedanceSucceeded,
      F.seedanceLastFrame,
      F.seedanceFailed,
      F.seedanceCancelled,
      F.seedanceExpired,
    ]) {
      expect(asPoll(API, readGenerationTask(API, fixture))).toEqual(fixture);
    }
  });

  test("every status reads as the mapping says, a start as queued, and expired as a timeout", () => {
    expect(readGenerationTask(API, F.seedanceStart)).toEqual({ id: ID, status: "queued" });
    expect(readGenerationTask(API, F.seedanceQueued).status).toBe("queued");
    expect(readGenerationTask(API, F.seedanceRunning).status).toBe("running");
    expect(readGenerationTask(API, F.seedanceSucceeded).status).toBe("succeeded");
    expect(readGenerationTask(API, F.seedanceCancelled).status).toBe("cancelled");
    expect(readGenerationTask(API, F.seedanceFailed)).toEqual({
      id: ID,
      model: "dreamina-seedance-2-5-260628",
      status: "failed",
      error: {
        message: "The request failed because the output video may contain sensitive information.",
        code: "OutputVideoSensitiveContentDetected",
        type: "content_filter",
      },
      createdAt: 1795080615,
      updatedAt: 1795080700,
    });
    const expired = readGenerationTask(API, F.seedanceExpired);
    expect(expired.status).toBe("failed");
    expect(expired.error).toEqual({
      message: "The task expired before it ended",
      type: "timeout",
      code: "expired",
    });
    expect(expired.extensions).toEqual({
      [API]: { status: "expired", execution_expires_after: 3600 },
    });
  });

  test("a task's video has its duration, its last frame is an image, and it has times and usage", () => {
    expect(readGenerationTask(API, F.seedanceSucceeded)).toEqual({
      id: "cgt-2025****",
      model: "dreamina-seedance-2-5-260628",
      status: "succeeded",
      outputs: [
        {
          type: "video",
          media: url(
            "https://ark-content-generation-ap-southeast-1.tos-ap-southeast-1.volces.com/****",
          ),
          duration: 5,
        },
      ],
      usage: { outputTokens: 246840, totalTokens: 246840 },
      createdAt: 1765510475,
      updatedAt: 1765510559,
      extensions: {
        [API]: {
          seed: 58944,
          resolution: "1080p",
          ratio: "16:9",
          framespersecond: 24,
          service_tier: "default",
          execution_expires_after: 172800,
        },
      },
    });
    expect(readGenerationTask(API, F.seedanceLastFrame).outputs).toEqual([
      { type: "video", media: url("https://ark-content.example.com/train.mov"), duration: 8 },
      { type: "image", media: url("https://ark-content.example.com/train-last.jpeg") },
    ]);
    // A task without its video keeps its duration in the extensions.
    expect(readGenerationTask(API, F.seedanceQueued).extensions?.[API]?.duration).toBe(5);
  });

  test("status wins over a stale extension, and a status it doesn't know goes back as it was", () => {
    const expired = readGenerationTask(API, F.seedanceExpired);
    expect(
      (
        asPoll(API, { ...expired, status: "cancelled", error: undefined }).body as {
          status: string;
        }
      ).status,
    ).toBe("cancelled");
    const paused: AiHttpResponse = {
      status: 200,
      body: { id: ID, status: "paused", created_at: 1795080615, updated_at: 1795080615 },
    };
    const task = readGenerationTask(API, paused);
    expect(task.status).toBeUndefined();
    expect(asPoll(API, task)).toEqual(paused);
  });

  test("a start is the id alone, and a poll fills the times it lacks", () => {
    expect(asStart(API, { id: ID, status: "running" })).toEqual({ status: 200, body: { id: ID } });
    expect(codeOf(() => asStart(API, { status: "queued" }))).toBe("AI_UNMAPPED");
    expect(codeOf(() => asStart(API, { id: ID, status: "succeeded" }))).toBe("AI_UNMAPPED");
    expect(codeOf(() => asPoll(API, { status: "queued" }))).toBe("AI_UNMAPPED");
    const before = Math.floor(Date.now() / 1000);
    const body = asPoll(API, { id: ID, status: "queued" }).body as Record<string, number>;
    expect(body.created_at).toBeGreaterThanOrEqual(before);
    expect(body.updated_at).toBe(body.created_at as number);
  });

  test("a poll GETs the task, and a cancel DELETEs it only while it is queued", () => {
    expect(pollGeneration(API, readGenerationTask(API, F.seedanceStart))).toEqual({
      method: "GET",
      prefix: "/v3",
      path: `/contents/generations/tasks/${ID}`,
    });
    expect(pollGeneration(API, { id: "cgt/1 2" })?.path).toBe(
      "/contents/generations/tasks/cgt%2F1%202",
    );
    expect(cancelGeneration(API, { id: ID, status: "queued" })).toEqual({
      method: "DELETE",
      prefix: "/v3",
      path: `/contents/generations/tasks/${ID}`,
    });
    for (const status of ["running", "succeeded", "failed", "cancelled", undefined]) {
      expect(cancelGeneration(API, { id: ID, status })).toBeUndefined();
    }
    expect(codeOf(() => pollGeneration(API, { status: "running" }))).toBe("AI_INVALID");
    expect(codeOf(() => cancelGeneration(API, { status: "queued" }))).toBe("AI_INVALID");
  });

  test("outputs it can't hold fail, text drops, and so do details without a field", () => {
    const { code, items } = unmapped((fallback) =>
      writeGenerationTask(
        API,
        {
          id: ID,
          status: "succeeded",
          progress: 1,
          createdAt: 1,
          updatedAt: 2,
          usage: { inputTokens: 3, outputTokens: 4 },
          outputs: [
            { type: "video", media: url("https://example.com/v.mp4"), width: 1280, height: 720 },
            { type: "video", media: url("https://example.com/w.mp4") },
            { type: "image", media: png },
            { type: "audio", media: url("https://example.com/a.mp3") },
            { type: "text", text: "Done" },
          ],
        },
        { fallback },
      ),
    );
    expect(code).toBe("AI_UNMAPPED");
    expect(items).toEqual([
      "field outputs[0].width drop",
      "field outputs[0].height drop",
      "item outputs[1] fail",
      "item outputs[2] fail",
      "item outputs[3] fail",
      "item outputs[4] drop",
      "field usage.inputTokens drop",
      "field progress drop",
    ]);
  });
});

describe("errors of xAI and Ark", () => {
  const apis = ["xai.images", "xai.videos", "ark.images", "ark.videos"] as const;

  test("an answer of 400 or above isn't a task", () => {
    for (const api of apis) {
      expect(codeOf(() => readGenerationTask(api, F.xaiError))).toBe("AI_INVALID");
      expect(codeOf(() => readGenerationTask(api, F.arkRateLimitError))).toBe("AI_INVALID");
    }
  });

  test("an answer that isn't the structure of the API's answers fails", () => {
    for (const api of apis) {
      expect(codeOf(() => readGenerationTask(api, { status: 200, body: "ok" }))).toBe("AI_INVALID");
      expect(
        codeOf(() => readGenerationRequest(api, { method: "POST", path: "/elsewhere", body: {} })),
      ).toBe("AI_INVALID");
    }
  });

  // xAI's SDK, @grok/sdk 0.2.13, reads an error body's message from a string `error` beside its
  // `code`, or from OpenAI's `error` object, and reads 529 as an overload.
  // @doc docs/reference/ai.md#xai-images
  // @decision .agents/decisions/261205_223626-ai-mappings-after-the-vendor-check.md#xai
  test("xAI's errors read in its shape, { code, error }, and in OpenAI's, and write in xAI's", () => {
    for (const api of ["xai.images", "xai.videos"] as const) {
      const error = readError(api, F.xaiError.body, 400);
      expect(error).toEqual({
        message: "Unsupported aspect ratio 7:3",
        code: "Client specified an invalid argument",
        type: "invalid_request",
        status: 400,
      });
      expect(writeError(api, error)).toEqual(F.xaiError);
      // OpenAI's shape reads as before, and writes in xAI's, which has no field for the parameter.
      const openai = readError(api, F.xaiOpenAiError.body, 400);
      expect(openai).toEqual({
        message: "Unsupported aspect ratio 7:3",
        type: "invalid_request",
        code: "invalid_argument",
        param: "aspect_ratio",
        status: 400,
      });
      expect(writeError(api, openai)).toEqual({
        status: 400,
        body: { code: "invalid_argument", error: "Unsupported aspect ratio 7:3" },
      });
      // A field of its own goes back, but no extension takes the place of the message.
      const kept = readError(api, { code: "c", error: "m", request_id: "r-1" }, 404);
      expect(kept).toEqual({
        message: "m",
        code: "c",
        type: "not_found",
        status: 404,
        extensions: { [api]: { request_id: "r-1" } },
      });
      expect(writeError(api, kept)).toEqual({
        status: 404,
        body: { code: "c", error: "m", request_id: "r-1" },
      });
      const odd = readError(api, { error: { message: "m", type: "odd_error" } }, 400);
      expect(odd.extensions).toEqual({ [api]: { error: { type: "odd_error" } } });
      expect(writeError(api, odd)).toEqual({ status: 400, body: { error: "m" } });
      // content_filter is an invalid request, and an error without a code is written without one.
      expect(writeError(api, { message: "blocked", type: "content_filter" })).toEqual({
        status: 400,
        body: { error: "blocked" },
      });
    }
  });

  // @doc docs/reference/ai.md#xai-images
  // @decision .agents/decisions/261205_223626-ai-mappings-after-the-vendor-check.md#xai
  test("529 reads as overloaded in either shape, as xAI's SDK reads it, and keeps its status", () => {
    for (const api of ["xai.images", "xai.videos"] as const) {
      const error = readError(api, F.xaiOverloaded.body, 529);
      expect(error).toEqual({
        message: "The service is overloaded, try again later",
        code: "Service overloaded",
        type: "overloaded",
        status: 529,
      });
      expect(writeError(api, error)).toEqual(F.xaiOverloaded);
      expect(readError(api, { error: { message: "Busy" } }, 529).type).toBe("overloaded");
      expect(readError(api, "Busy", 529)).toEqual({
        message: "Busy",
        type: "overloaded",
        status: 529,
      });
      // An overload without a status of its own is written with 503.
      expect(writeError(api, { message: "Busy", type: "overloaded" }).status).toBe(503);
    }
  });

  // @doc docs/reference/ai.md#xai-images
  // @decision .agents/decisions/261205_223626-ai-mappings-after-the-vendor-check.md#xai
  test("an error of OpenAI's Images API converts to xAI's shape", () => {
    const moderated = readError(
      "openai.images",
      {
        error: {
          message: "Your request was rejected by the safety system.",
          type: "image_generation_user_error",
          param: null,
          code: "moderation_blocked",
        },
      },
      400,
    );
    expect(moderated.type).toBe("content_filter");
    expect(writeError("xai.images", moderated)).toEqual({
      status: 400,
      body: {
        code: "moderation_blocked",
        error: "Your request was rejected by the safety system.",
      },
    });
  });

  test("Ark's moderation codes read as content_filter, which is its moderation error, with 400", () => {
    for (const api of ["ark.images", "ark.videos"] as const) {
      const moderation = readError(api, F.arkModerationError.body, 400);
      expect(moderation.type).toBe("content_filter");
      expect(moderation.code).toBe("InputTextSensitiveContentDetected");
      expect(writeError(api, moderation)).toEqual(F.arkModerationError);
      const limit = readError(api, F.arkRateLimitError.body, 429);
      expect(limit.type).toBe("rate_limit");
      expect(writeError(api, limit)).toEqual(F.arkRateLimitError);
      expect(writeError(api, { message: "blocked", type: "content_filter" })).toEqual({
        status: 400,
        body: {
          error: {
            message: "blocked",
            type: "invalid_request_error",
            param: null,
            code: "SensitiveContentDetected",
          },
        },
      });
    }
  });
});
