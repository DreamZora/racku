/**
 * Tests of `minimax.videos`, `luma.generations`, and `alibaba.videos`: round trips of their
 * requests, starts, polls, and errors; each line of their mappings; the fields they keep in the
 * extensions; statuses and times; polls and cancels; what they have no equivalent for, with its
 * default; and a conversion from MiniMax to Wan.
 *
 * @decision .agents/decisions/261128_063814-ai-generation-formats.md#tests
 * @decision .agents/decisions/261128_063814-ai-generation-formats.md#the-mappings
 * @decision .agents/decisions/261128_063814-ai-generation-formats.md#what-fails-without-a-fallback
 * @decision .agents/decisions/261128_063814-ai-generation-formats.md#normalizations
 * @decision .agents/decisions/261128_063814-ai-generation-formats.md#the-connector
 * @decision .agents/decisions/261205_223626-ai-mappings-after-the-vendor-check.md#luma
 * @decision .agents/decisions/261205_223626-ai-mappings-after-the-vendor-check.md#minimax-and-wan
 * @decision .agents/decisions/261205_223626-ai-mappings-after-the-vendor-check.md#tests
 */
import { describe, expect, test } from "bun:test";
import {
  type AiHttpRequest,
  type AiHttpResponse,
  cancelGeneration,
  convertGenerationRequest,
  convertGenerationTask,
  type GenerationApi,
  type GenerationInput,
  type GenerationRequest,
  type GenerationTask,
  pollGeneration,
  readError,
  readGenerationRequest,
  readGenerationTask,
  type Unmapped,
  writeError,
  writeGenerationRequest,
  writeGenerationTask,
} from "racku/ai";
import { RackError } from "../src/errors.ts";
import * as F from "./fixtures/ai/generation/minimax-luma-alibaba.ts";

const MINIMAX = "minimax.videos";
const LUMA = "luma.generations";
const ALIBABA = "alibaba.videos";

const PNG_BYTES = Uint8Array.fromBase64(F.PNG);

function codeOf(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    if (error instanceof RackError) return error.code;
    throw error;
  }
  return "none";
}

/** The items that a write lists in its `AI_UNMAPPED` error. */
function failed(run: () => unknown): { kind: string; path: string }[] {
  try {
    run();
  } catch (error) {
    if (error instanceof RackError && error.code === "AI_UNMAPPED") {
      return (error.data as { items: { kind: string; path: string }[] }).items;
    }
    throw error;
  }
  return [];
}

/** A fallback that records what it sees and answers with each item's default. */
function recorder(): { seen: [string, string, string][]; fallback: (item: Unmapped) => undefined } {
  const seen: [string, string, string][] = [];
  return {
    seen,
    fallback: (item) => {
      seen.push([item.kind, item.path, item.otherwise]);
      return undefined;
    },
  };
}

function roundTrip(api: GenerationApi, fixture: AiHttpRequest): void {
  expect(writeGenerationRequest(api, readGenerationRequest(api, fixture))).toEqual(
    structuredClone(fixture),
  );
}

function taskTrip(api: GenerationApi, fixture: AiHttpResponse, answer: "get" | "start"): void {
  expect(writeGenerationTask(api, readGenerationTask(api, fixture), { answer })).toEqual(
    structuredClone(fixture),
  );
}

const url = (value: string) => ({ type: "url" as const, url: value });
const png = { type: "data" as const, data: PNG_BYTES, mediaType: "image/png" };

// @doc docs/reference/ai.md#minimax
describe("MiniMax's video generation", () => {
  // A text-to-video request, which MiniMax requires a ratio for.
  const base: GenerationRequest = {
    output: "video",
    model: "MiniMax-H3",
    prompt: "p",
    resolution: "768p",
    duration: 6,
    aspectRatio: "16:9",
  };

  test("requests come back as they were", () => {
    for (const fixture of [F.minimaxText, F.minimaxSilent, F.minimaxFrames, F.minimaxReferences]) {
      roundTrip(MINIMAX, fixture);
    }
  });

  test("the fields of a request read as the mapping says", () => {
    expect(readGenerationRequest(MINIMAX, F.minimaxFrames)).toEqual({
      output: "video",
      model: "MiniMax-H3-Max",
      prompt: "Pull focus to the people in the background and add more steam to the ramen bowl.",
      inputs: [
        {
          type: "image",
          role: "first_frame",
          media: url("https://cdn.hailuoai.com/prod/hailuo_demo/inputs/first.png"),
        },
        { type: "image", role: "last_frame", media: png },
      ],
      resolution: "768p",
      duration: 6,
      aspectRatio: "auto",
      audio: true,
      watermark: true,
      callbackUrl: "https://example.com/minimax/callback",
      extensions: {
        [MINIMAX]: { response_format: "flat", extra: { prompt_expansion_mode: "quality" } },
      },
    });
    expect(readGenerationRequest(MINIMAX, F.minimaxText)).toEqual({
      output: "video",
      model: "MiniMax-H3",
      prompt: "A boy playing basketball by the sea",
      resolution: "2k",
      duration: 5,
      aspectRatio: "16:9",
    });
  });

  test("references read as inputs, with a file of MiniMax's and the fields of their items", () => {
    expect(readGenerationRequest(MINIMAX, F.minimaxReferences).inputs).toEqual([
      {
        type: "video",
        role: "reference",
        media: url("https://cdn.hailuoai.com/prod/hailuo_demo/inputs/video1.mp4"),
      },
      {
        type: "audio",
        role: "reference",
        media: url("https://cdn.hailuoai.com/prod/hailuo_demo/inputs/audio1.mp3"),
      },
      {
        type: "image",
        role: "reference",
        media: { type: "file", id: "304188934406242", vendor: "minimax" },
        extensions: { [MINIMAX]: { image_url: { detail: "high" }, weight: 0.5 } },
      },
    ]);
  });

  // @doc docs/reference/ai.md#generation-normalizations
  test("an image without a role reads as a first frame, and is written with the role", () => {
    const form = readGenerationRequest(MINIMAX, F.minimaxBareImage);
    expect(form.inputs).toEqual([
      { type: "image", role: "first_frame", media: url("https://example.com/kite.jpg") },
    ]);
    const normalized = structuredClone(F.minimaxBareImage);
    const content = normalized.body?.content as Record<string, unknown>[];
    (content[1] as Record<string, unknown>).role = "first_frame";
    expect(writeGenerationRequest(MINIMAX, form)).toEqual(normalized);
  });

  test("the prompt is written as the first item of content, and items it can't map are kept", () => {
    const image = {
      type: "image_url",
      image_url: { url: "https://example.com/a.png" },
      role: "first_frame",
    };
    const unknown = { type: "draft_task", draft_task: { id: "d-1" } };
    const second = { type: "text", text: "a second text" };
    const form = readGenerationRequest(MINIMAX, {
      method: "POST",
      path: "/video_generation",
      body: {
        model: "MiniMax-H3",
        content: [image, { type: "text", text: "p" }, unknown, second],
        resolution: "768P",
        duration: 6,
      },
    });
    expect(form.prompt).toBe("p");
    expect(form.inputs?.slice(1)).toEqual([
      { type: "vendor", api: MINIMAX, value: unknown },
      { type: "vendor", api: MINIMAX, value: second },
    ]);
    expect(writeGenerationRequest(MINIMAX, form).body?.content).toEqual([
      { type: "text", text: "p" },
      image,
      unknown,
      second,
    ]);
  });

  // @doc docs/reference/ai.md#generation-what-fails-without-a-fallback
  test("a request without resolution or duration fails as required items", () => {
    expect(
      failed(() => writeGenerationRequest(MINIMAX, { ...base, resolution: undefined })),
    ).toEqual([{ kind: "required", path: "resolution" }]);
    expect(
      failed(() =>
        writeGenerationRequest(MINIMAX, { output: "video", prompt: "p" }, { fallback: undefined }),
      ),
    ).toEqual([
      { kind: "required", path: "model" },
      { kind: "required", path: "resolution" },
      { kind: "required", path: "duration" },
      // A request of text alone is text-to-video, which requires a ratio.
      { kind: "required", path: "aspectRatio" },
    ]);
    const written = writeGenerationRequest(
      MINIMAX,
      { output: "video", model: "MiniMax-H3", prompt: "p", aspectRatio: "16:9" },
      {
        fallback: (item) =>
          item.path === "resolution" ? { raw: { resolution: "768P" } } : { raw: { duration: 6 } },
      },
    );
    expect(written.body).toEqual({
      model: "MiniMax-H3",
      content: [{ type: "text", text: "p" }],
      resolution: "768P",
      duration: 6,
      ratio: "16:9",
    });
  });

  // MiniMax's reference of its video generation, version 2: "Every request must include one
  // non-empty `text` item (the prompt is required)".
  // @doc docs/reference/ai.md#generation-what-fails-without-a-fallback
  test("every request needs the prompt, which an item of text of MiniMax's own can hold", () => {
    expect(failed(() => writeGenerationRequest(MINIMAX, { ...base, prompt: undefined }))).toEqual([
      { kind: "required", path: "prompt" },
    ]);
    const text = { type: "text", text: "p", weight: 1 };
    expect(
      writeGenerationRequest(MINIMAX, {
        ...base,
        prompt: undefined,
        inputs: [{ type: "vendor", api: MINIMAX, value: text }],
      }).body?.content,
    ).toEqual([text]);
  });

  // MiniMax's reference: "Text-to-video (t2va, content contains only `text`): `ratio` is required
  // and cannot be `adaptive`", and image-to-video and reference-to-video take `adaptive`.
  // @doc docs/reference/ai.md#generation-what-fails-without-a-fallback
  test("text-to-video requires a ratio, and not the model's choice, which frames and references take", () => {
    expect(
      failed(() => writeGenerationRequest(MINIMAX, { ...base, aspectRatio: undefined })),
    ).toEqual([{ kind: "required", path: "aspectRatio" }]);
    expect(failed(() => writeGenerationRequest(MINIMAX, { ...base, aspectRatio: "auto" }))).toEqual(
      [{ kind: "field", path: "aspectRatio" }],
    );
    const replaced = writeGenerationRequest(
      MINIMAX,
      { ...base, aspectRatio: "auto" },
      { fallback: () => ({ replace: "9:16" }) },
    );
    expect(replaced.body?.ratio).toBe("9:16");
    const kept = writeGenerationRequest(MINIMAX, {
      ...base,
      aspectRatio: undefined,
      extensions: { [MINIMAX]: { ratio: "1:1" } },
    });
    expect(kept.body?.ratio).toBe("1:1");
    const frame: GenerationInput = {
      type: "image",
      role: "first_frame",
      media: url("https://e.com/a.png"),
    };
    const reference: GenerationInput = { ...frame, role: "reference" };
    for (const input of [frame, reference]) {
      expect(
        writeGenerationRequest(MINIMAX, { ...base, aspectRatio: "auto", inputs: [input] }).body
          ?.ratio,
      ).toBe("adaptive");
      const without = writeGenerationRequest(MINIMAX, {
        ...base,
        aspectRatio: undefined,
        inputs: [input],
      });
      expect(without.body?.ratio).toBeUndefined();
    }
  });

  test("fields it has no field for fail or drop, through the fallback", () => {
    const { seen, fallback } = recorder();
    const request: GenerationRequest = {
      ...base,
      negativePrompt: "blur",
      operation: "edit",
      count: 2,
      width: 1280,
      height: 720,
      format: "video/mp4",
      background: "transparent",
      seed: 7,
      quality: "high",
      enhancePrompt: true,
      userId: "user-42",
      extensions: { "ark.videos": { service_tier: "flex" } },
    };
    expect(codeOf(() => writeGenerationRequest(MINIMAX, request, { fallback }))).toBe(
      "AI_UNMAPPED",
    );
    expect(seen).toEqual([
      ["field", "negativePrompt", "fail"],
      ["field", "operation", "fail"],
      ["field", "count", "fail"],
      ["field", "width", "fail"],
      ["field", "height", "fail"],
      ["field", "format", "fail"],
      ["field", "background", "fail"],
      ["field", "seed", "drop"],
      ["field", "quality", "drop"],
      ["field", "enhancePrompt", "drop"],
      ["field", "userId", "drop"],
      ["extension", 'extensions["ark.videos"].service_tier', "drop"],
    ]);
    const kept = writeGenerationRequest(MINIMAX, {
      ...base,
      count: 1,
      watermark: false,
      seed: 7,
    });
    expect(kept.body).toEqual({
      model: "MiniMax-H3",
      content: [{ type: "text", text: "p" }],
      resolution: "768P",
      duration: 6,
      ratio: "16:9",
      aigc_watermark: false,
    });
  });

  test("a duration that isn't whole seconds fails, and a fallback can replace it", () => {
    expect(failed(() => writeGenerationRequest(MINIMAX, { ...base, duration: 5.5 }))).toEqual([
      { kind: "field", path: "duration" },
    ]);
    const written = writeGenerationRequest(
      MINIMAX,
      { ...base, duration: 5.5 },
      { fallback: () => ({ replace: 6 }) },
    );
    expect(written.body?.duration).toBe(6);
  });

  test("inputs it can't take fail, and its own vendor items go back as they were", () => {
    const inputs: GenerationInput[] = [
      { type: "image", role: "mask", media: png, maskMode: "white" },
      { type: "video", role: "source", media: url("https://example.com/v.mp4") },
      { type: "image", role: "style", media: png },
      { type: "video", role: "first_frame", media: url("https://example.com/v.mp4") },
      { type: "image", role: "reference", media: { type: "file", id: "f", vendor: "luma" } },
      { type: "image", role: "reference", media: { type: "text", text: "not an image" } },
    ];
    for (const input of inputs) {
      expect(codeOf(() => writeGenerationRequest(MINIMAX, { ...base, inputs: [input] }))).toBe(
        "AI_UNMAPPED",
      );
    }
    expect(
      codeOf(() =>
        writeGenerationRequest(MINIMAX, {
          ...base,
          inputs: [{ type: "vendor", api: LUMA, value: { image_ref: [] } }],
        }),
      ),
    ).toBe("AI_UNMAPPED");
    const own = { type: "draft_task", draft_task: { id: "d-1" } };
    expect(
      writeGenerationRequest(MINIMAX, {
        ...base,
        inputs: [{ type: "vendor", api: MINIMAX, value: own }],
      }).body?.content,
    ).toEqual([{ type: "text", text: "p" }, own]);
  });

  test("the start comes back as it was, and reads as queued", () => {
    const task = readGenerationTask(MINIMAX, F.minimaxStart);
    expect(task).toEqual({ id: F.MINIMAX_ID, status: "queued" });
    taskTrip(MINIMAX, F.minimaxStart, "start");
  });

  test("polls come back as they were, nested and flat, in every status", () => {
    for (const status of ["queued", "running", "succeeded", "failed", "cancelled"]) {
      for (const flat of [false, true]) {
        const fixture = F.minimaxPoll(status, flat);
        expect(readGenerationTask(MINIMAX, fixture).status).toBe(status);
        taskTrip(MINIMAX, fixture, "get");
      }
    }
    for (const fixture of [F.minimaxSucceeded, F.minimaxFlat, F.minimaxFailed]) {
      taskTrip(MINIMAX, fixture, "get");
    }
  });

  test("a poll reads as its task: the video with its duration, the usage, and Unix seconds", () => {
    expect(readGenerationTask(MINIMAX, F.minimaxSucceeded)).toEqual({
      id: F.MINIMAX_ID,
      model: "MiniMax-H3",
      status: "succeeded",
      createdAt: 1785125529,
      updatedAt: 1785125946,
      outputs: [
        {
          type: "video",
          media: url(
            "https://video-product.cdn.minimax.io/inference_output/rollout/2026-07-27/6c68f487-4b33-48cb-8c92-1631f63f6682/output.mp4",
          ),
          duration: 5,
        },
      ],
      usage: {
        inputTokens: 13500,
        outputTokens: 260390,
        totalTokens: 273890,
        extensions: {
          [MINIMAX]: {
            total_seconds: 5,
            input_seconds: 0,
            output_seconds: 5,
            input_image_count: 1,
            input_audio_seconds: 6,
          },
        },
      },
      extensions: {
        [MINIMAX]: {
          task: { resolution: "2K", ratio: "16:9", task_type: "generation", modality: "video" },
        },
      },
    });
    const flat = readGenerationTask(MINIMAX, F.minimaxFlat);
    expect(flat.extensions?.[MINIMAX]).toEqual({
      resolution: "2K",
      ratio: "16:9",
      task_type: "generation",
      modality: "video",
      response_format: "flat",
    });
    const written = writeGenerationTask(MINIMAX, {
      id: "1",
      status: "succeeded",
      createdAt: 1785125529.4,
      updatedAt: 1785125529.6,
    });
    expect(written).toEqual({
      status: 200,
      body: {
        task: { id: "1", status: "succeeded", created_at: 1785125529, updated_at: 1785125530 },
      },
    });
  });

  test("a task from elsewhere is written nested, and flat with response_format", () => {
    const task: GenerationTask = {
      id: "1",
      status: "running",
      extensions: { [MINIMAX]: { response_format: "flat" } },
    };
    expect(writeGenerationTask(MINIMAX, task).body).toEqual({ id: "1", status: "running" });
    expect(writeGenerationTask(MINIMAX, { id: "1", status: "running" }).body).toEqual({
      task: { id: "1", status: "running" },
    });
  });

  test("a failure that moderation refused reads as content_filter, and back", () => {
    expect(readGenerationTask(MINIMAX, F.minimaxFailed).error).toEqual({
      message: "video description contains sensitive content",
      code: "1026",
      type: "content_filter",
    });
    expect(
      writeGenerationTask(MINIMAX, {
        id: "1",
        status: "failed",
        error: { message: "refused", type: "content_filter" },
      }).body,
    ).toEqual({ task: { id: "1", status: "failed", error: { code: "1026", message: "refused" } } });
  });

  test("a status it doesn't know stays in the extensions, and status wins over a stale one", () => {
    const fixture = F.minimaxPoll("paused", false);
    const task = readGenerationTask(MINIMAX, fixture);
    expect(task.status).toBeUndefined();
    expect(task.extensions?.[MINIMAX]?.task).toMatchObject({ status: "paused" });
    taskTrip(MINIMAX, fixture, "get");
    const body = writeGenerationTask(MINIMAX, { ...task, status: "succeeded" }).body as {
      task: Record<string, unknown>;
    };
    expect(body.task.status).toBe("succeeded");
  });

  test("tasks that its answers can't hold fail, and details drop", () => {
    const video = { type: "video" as const, media: url("https://example.com/a.mp4") };
    const running: GenerationTask = { id: "1", status: "running" };
    expect(failed(() => writeGenerationTask(MINIMAX, { status: "running" }))).toEqual([
      { kind: "required", path: "id" },
    ]);
    expect(failed(() => writeGenerationTask(MINIMAX, { id: "1" }))).toEqual([
      { kind: "required", path: "status" },
    ]);
    for (const outputs of [
      [{ type: "image" as const, media: url("https://example.com/a.png") }],
      [{ type: "video" as const, media: { ...png, mediaType: "video/mp4" } }],
      [video, video],
    ]) {
      expect(codeOf(() => writeGenerationTask(MINIMAX, { ...running, outputs }))).toBe(
        "AI_UNMAPPED",
      );
    }
    const { seen, fallback } = recorder();
    const written = writeGenerationTask(
      MINIMAX,
      {
        ...running,
        progress: 0.5,
        outputs: [
          { type: "text", text: "a note" },
          { ...video, width: 1280 },
        ],
      },
      { fallback },
    );
    expect(written.body).toEqual({
      task: { id: "1", status: "running", content: { url: "https://example.com/a.mp4" } },
    });
    expect(seen).toEqual([
      ["item", "outputs[0]", "drop"],
      ["field", "outputs[1].width", "drop"],
      ["field", "progress", "drop"],
    ]);
  });

  test("the start's answer holds only the id of a task that hasn't ended", () => {
    const { seen, fallback } = recorder();
    expect(
      writeGenerationTask(MINIMAX, { id: "1", status: "running" }, { answer: "start", fallback }),
    ).toEqual({ status: 200, body: { task_id: "1" } });
    expect(seen).toEqual([["field", "status", "drop"]]);
    expect(
      failed(() =>
        writeGenerationTask(MINIMAX, { id: "1", status: "succeeded" }, { answer: "start" }),
      ),
    ).toEqual([{ kind: "field", path: "status" }]);
    expect(
      failed(() => writeGenerationTask(MINIMAX, { status: "queued" }, { answer: "start" })),
    ).toEqual([{ kind: "required", path: "id" }]);
  });

  // @doc docs/reference/ai.md#the-generation-connector
  test("a poll asks for the task by its id, and only a queued task is cancelled", () => {
    expect(pollGeneration(MINIMAX, { id: "4240/1" })).toEqual({
      method: "GET",
      prefix: "/v2",
      path: "/query/video_generation/4240%2F1",
    });
    expect(cancelGeneration(MINIMAX, { id: F.MINIMAX_ID, status: "queued" })).toEqual({
      method: "DELETE",
      prefix: "/v2",
      path: `/video_generation/${F.MINIMAX_ID}`,
    });
    for (const status of ["running", "succeeded", "failed", "cancelled", undefined]) {
      expect(cancelGeneration(MINIMAX, { id: F.MINIMAX_ID, status })).toBeUndefined();
    }
    expect(codeOf(() => pollGeneration(MINIMAX, { status: "queued" }))).toBe("AI_INVALID");
    expect(codeOf(() => cancelGeneration(MINIMAX, { status: "queued" }))).toBe("AI_INVALID");
  });

  // @doc docs/reference/ai.md#errors-of-the-generation-apis
  test("errors read with their type and internal code, and are written back as they were", () => {
    expect(codeOf(() => readGenerationTask(MINIMAX, F.minimaxBadRequest))).toBe("AI_INVALID");
    const error = readError(MINIMAX, F.minimaxBadRequest.body, 400);
    expect(error).toEqual({
      message:
        "invalid params, content must include a non-empty text item (prompt is required) (2013)",
      type: "invalid_request",
      code: "2013",
      status: 400,
      extensions: { [MINIMAX]: { request_id: "021785229015510a2c883cf675b9804d" } },
    });
    for (const fixture of [F.minimaxBadRequest, F.minimaxSensitive, F.minimaxRateLimit]) {
      expect(writeError(MINIMAX, readError(MINIMAX, fixture.body, fixture.status))).toEqual(
        structuredClone(fixture),
      );
    }
    expect(readError(MINIMAX, F.minimaxSensitive.body, 422).type).toBe("content_filter");
    expect(readError(MINIMAX, F.minimaxRateLimit.body)).toMatchObject({
      type: "rate_limit",
      status: 429,
    });
    expect(writeError(MINIMAX, { message: "refused", type: "content_filter" })).toEqual({
      status: 422,
      body: {
        type: "error",
        error: { type: "unprocessable_entity_error", message: "refused", http_code: "422" },
      },
    });
    expect(writeError(MINIMAX, { message: "busy", type: "overloaded" }).status).toBe(529);
  });
});

// @doc docs/reference/ai.md#luma
describe("Luma's Agents API", () => {
  const base: GenerationRequest = { output: "video", model: "ray-3.2", prompt: "p" };

  test("requests come back as they were", () => {
    for (const fixture of [
      F.lumaVideo,
      F.lumaFrames,
      F.lumaEdit,
      F.lumaEditOfGeneration,
      F.lumaReframe,
      F.lumaImage,
      F.lumaImageEdit,
      F.lumaImageReferences,
    ]) {
      roundTrip(LUMA, fixture);
    }
  });

  test("the fields of a request read as the mapping says", () => {
    expect(readGenerationRequest(LUMA, F.lumaFrames)).toEqual({
      output: "video",
      model: "ray-3.2",
      prompt: "The paper crane unfolds into a map",
      aspectRatio: "21:9",
      resolution: "1080p",
      duration: 5,
      userId: "user-42",
      inputs: [
        { type: "image", role: "first_frame", media: url("https://example.com/crane.jpg") },
        { type: "image", role: "last_frame", media: png },
      ],
      extensions: { [LUMA]: { video: { hdr: false }, web_search: false } },
    });
    expect(readGenerationRequest(LUMA, F.lumaEdit)).toEqual({
      output: "video",
      operation: "edit",
      model: "ray-3.2",
      prompt: "Transform the scene into moonlit 35mm film footage",
      resolution: "720p",
      inputs: [
        {
          type: "video",
          role: "source",
          media: { type: "url", url: "https://example.com/source.mp4", mediaType: "video/mp4" },
        },
      ],
      extensions: { [LUMA]: { video: { edit: { strength: "flex_2" } } } },
    });
    // An image's source is what the edit changes, and image_ref holds references.
    expect(readGenerationRequest(LUMA, F.lumaImageEdit)).toEqual({
      output: "image",
      model: "uni-1",
      prompt: "Make the sky purple",
      inputs: [
        {
          type: "image",
          role: "source",
          media: { type: "file", id: "a1b2c3d4-e5f6-7890-abcd-ef0123456789", vendor: "luma" },
        },
        { type: "image", role: "reference", media: url("https://example.com/style.jpg") },
      ],
    });
    expect(readGenerationRequest(LUMA, F.lumaImageReferences)).toEqual({
      output: "image",
      prompt: "The product on a beach at golden hour, lit as in the references",
      format: "image/jpeg",
      inputs: [
        { type: "image", role: "reference", media: url("https://example.com/product.jpg") },
        { type: "image", role: "reference", media: png },
      ],
    });
    expect(readGenerationRequest(LUMA, F.lumaImage)).toMatchObject({
      format: "image/png",
      extensions: { [LUMA]: { style: "auto" } },
    });
  });

  test("a type the form doesn't know, and a generation as the source, stay in the extensions", () => {
    const reframe = readGenerationRequest(LUMA, F.lumaReframe);
    expect(reframe.output).toBe("video");
    expect(reframe.extensions?.[LUMA]?.type).toBe("video_reframe");
    const chained = readGenerationRequest(LUMA, F.lumaEditOfGeneration);
    expect(chained.operation).toBe("edit");
    expect(chained.inputs).toBeUndefined();
    expect(chained.extensions?.[LUMA]?.source).toEqual({ generation_id: F.LUMA_ID });
  });

  test("the type follows the output and the inputs, and Luma's default type is written", () => {
    const source = { type: "video" as const, role: "source", media: url("https://e.com/v.mp4") };
    const reference = { type: "image" as const, role: "reference", media: png };
    const typeOf = (request: GenerationRequest) => writeGenerationRequest(LUMA, request).body?.type;
    expect(typeOf(base)).toBe("video");
    expect(typeOf({ ...base, inputs: [source] })).toBe("video_edit");
    expect(typeOf({ ...base, operation: "edit" })).toBe("video_edit");
    expect(typeOf({ ...base, output: "image", model: "uni-1" })).toBe("image");
    // A reference guides a new image; a source makes an edit.
    expect(typeOf({ ...base, output: "image", model: "uni-1", inputs: [reference] })).toBe("image");
    expect(
      typeOf({
        ...base,
        output: "image",
        model: "uni-1",
        inputs: [{ ...reference, role: "source" }],
      }),
    ).toBe("image_edit");
    const bare = readGenerationRequest(LUMA, {
      method: "POST",
      path: "/generations",
      body: { model: "uni-1", prompt: "A sunset over the ocean" },
    });
    expect(bare.output).toBe("image");
    expect(writeGenerationRequest(LUMA, bare).body).toEqual({
      model: "uni-1",
      prompt: "A sunset over the ocean",
      type: "image",
    });
    expect(writeGenerationRequest(LUMA, { ...base, aspectRatio: "auto" }).body).toEqual({
      model: "ray-3.2",
      prompt: "p",
      type: "video",
    });
  });

  test("fields it has no field for fail or drop, through the fallback", () => {
    const { seen, fallback } = recorder();
    const request: GenerationRequest = {
      ...base,
      negativePrompt: "blur",
      operation: "extend",
      count: 2,
      width: 1280,
      height: 720,
      format: "video/mp4",
      background: "transparent",
      audio: true,
      watermark: true,
      callbackUrl: "https://example.com/hook",
      seed: 7,
      quality: "high",
      enhancePrompt: false,
    };
    expect(codeOf(() => writeGenerationRequest(LUMA, request, { fallback }))).toBe("AI_UNMAPPED");
    expect(seen).toEqual([
      ["field", "operation", "fail"],
      ["field", "negativePrompt", "fail"],
      ["field", "count", "fail"],
      ["field", "width", "fail"],
      ["field", "height", "fail"],
      ["field", "format", "fail"],
      ["field", "background", "fail"],
      ["field", "audio", "fail"],
      ["field", "watermark", "fail"],
      ["field", "callbackUrl", "fail"],
      ["field", "seed", "drop"],
      ["field", "quality", "drop"],
      ["field", "enhancePrompt", "drop"],
    ]);
  });

  test("inputs it can't take fail", () => {
    const frame = { type: "image" as const, role: "first_frame", media: png };
    for (const inputs of [
      [{ type: "image" as const, role: "reference", media: png }],
      [{ type: "image" as const, role: "mask", media: png, maskMode: "white" as const }],
      [{ type: "audio" as const, role: "reference", media: url("https://e.com/a.mp3") }],
      [{ type: "video" as const, role: "first_frame", media: url("https://e.com/v.mp4") }],
      [frame, frame],
      [{ ...frame, media: { type: "file" as const, id: "f", vendor: "minimax" } }],
    ]) {
      expect(codeOf(() => writeGenerationRequest(LUMA, { ...base, inputs }))).toBe("AI_UNMAPPED");
    }
  });

  // Luma's guides: "source.url and source.data both require a video/* source.media_type".
  // @doc docs/reference/ai.md#generation-what-fails-without-a-fallback
  // @doc docs/reference/ai.md#generation-normalizations
  test("a video's media type is its media's own or its URL's extension, and required otherwise", () => {
    const sourceOf = (
      media: GenerationInput["media"],
      options?: Parameters<typeof writeGenerationRequest>[2],
    ) =>
      writeGenerationRequest(
        LUMA,
        { ...base, inputs: [{ type: "video", role: "source", media }] },
        options,
      ).body?.source;
    expect(sourceOf(url("https://e.com/v.mp4"))).toEqual({
      url: "https://e.com/v.mp4",
      media_type: "video/mp4",
    });
    expect(sourceOf(url("https://e.com/v.mov"))).toEqual({
      url: "https://e.com/v.mov",
      media_type: "video/quicktime",
    });
    expect(sourceOf(url("https://e.com/clip.WEBM?sig=1#t=2"))).toEqual({
      url: "https://e.com/clip.WEBM?sig=1#t=2",
      media_type: "video/webm",
    });
    expect(sourceOf({ type: "url", url: "https://e.com/stream", mediaType: "video/mp4" })).toEqual({
      url: "https://e.com/stream",
      media_type: "video/mp4",
    });
    expect(sourceOf({ ...png, mediaType: "video/mp4" })).toEqual({
      data: F.PNG,
      media_type: "video/mp4",
    });
    expect(sourceOf({ type: "file", id: "f-1", vendor: "luma" })).toEqual({ file_id: "f-1" });
    // Only the path counts, and only the extensions of the videos that Luma takes.
    for (const address of [
      "https://e.com/stream",
      "https://e.com/v.mkv",
      "https://v.mp4.example/watch",
      "https://e.com/watch?file=v.mp4",
    ]) {
      expect(failed(() => sourceOf(url(address)))).toEqual([
        { kind: "required", path: "inputs[0].media.mediaType" },
      ]);
    }
    expect(
      sourceOf(url("https://e.com/stream"), {
        fallback: () => ({ raw: { media_type: "video/mp4" } }),
      }),
    ).toEqual({ url: "https://e.com/stream", media_type: "video/mp4" });
  });

  // Luma's guides: "`image_ref` is not image editing", with up to 9 references.
  // @doc docs/reference/ai.md#generation-what-fails-without-a-fallback
  test("an image's references guide it in image_ref, up to 9 or 8 beside a source", () => {
    const image = (index: number): GenerationInput => ({
      type: "image",
      role: "reference",
      media: url(`https://e.com/${index}.png`),
    });
    const request: GenerationRequest = { output: "image", prompt: "p" };
    const nine = Array.from({ length: 9 }, (_, index) => image(index));
    expect(writeGenerationRequest(LUMA, { ...request, inputs: nine }).body).toEqual({
      prompt: "p",
      type: "image",
      image_ref: nine.map((_, index) => ({ url: `https://e.com/${index}.png` })),
    });
    expect(
      failed(() => writeGenerationRequest(LUMA, { ...request, inputs: [...nine, image(9)] })),
    ).toEqual([{ kind: "item", path: "inputs[9]" }]);
    const source: GenerationInput = {
      type: "image",
      role: "source",
      media: { type: "file", id: "f-1", vendor: "luma" },
    };
    const edit = writeGenerationRequest(LUMA, { ...request, inputs: [source, ...nine.slice(1)] });
    expect(edit.body).toEqual({
      prompt: "p",
      type: "image_edit",
      source: { file_id: "f-1" },
      image_ref: nine.slice(1).map((_, index) => ({ url: `https://e.com/${index + 1}.png` })),
    });
    expect(
      failed(() => writeGenerationRequest(LUMA, { ...request, inputs: [...nine, source] })),
    ).toEqual([{ kind: "item", path: "inputs[8]" }]);
    // A list with an item that isn't the media of an image, such as a generation, stays whole.
    const listed = [{ url: "https://e.com/a.png" }, { generation_id: F.LUMA_ID }];
    const kept = readGenerationRequest(LUMA, {
      method: "POST",
      path: "/generations",
      body: { type: "image", prompt: "p", image_ref: listed },
    });
    expect(kept.inputs).toBeUndefined();
    expect(kept.extensions?.[LUMA]?.image_ref).toEqual(listed);
  });

  // @doc docs/reference/ai.md#generation-what-fails-without-a-fallback
  test("an image's format is its output_format, png or jpeg, and resolution and duration have no field", () => {
    const image: GenerationRequest = { output: "image", prompt: "p" };
    expect(writeGenerationRequest(LUMA, { ...image, format: "image/jpeg" }).body).toEqual({
      prompt: "p",
      type: "image",
      output_format: "jpeg",
    });
    expect(failed(() => writeGenerationRequest(LUMA, { ...image, format: "image/webp" }))).toEqual([
      { kind: "field", path: "format" },
    ]);
    expect(
      failed(() => writeGenerationRequest(LUMA, { ...image, resolution: "2k", duration: 5 })),
    ).toEqual([
      { kind: "field", path: "resolution" },
      { kind: "field", path: "duration" },
    ]);
    // A video's format has no field.
    expect(failed(() => writeGenerationRequest(LUMA, { ...base, format: "video/mp4" }))).toEqual([
      { kind: "field", path: "format" },
    ]);
    // A video's options in a request of an image, and formats the form doesn't map, stay.
    expect(
      readGenerationRequest(LUMA, {
        method: "POST",
        path: "/generations",
        body: { type: "image", prompt: "p", video: { resolution: "720p" }, output_format: "webp" },
      }),
    ).toEqual({
      output: "image",
      prompt: "p",
      extensions: { [LUMA]: { video: { resolution: "720p" }, output_format: "webp" } },
    });
  });

  // Luma's guides: uni-1 is the default model of images, and a prompt is required.
  // @doc docs/reference/ai.md#generation-what-fails-without-a-fallback
  test("an image may leave the model to Luma's default, and every request needs a prompt", () => {
    expect(writeGenerationRequest(LUMA, { output: "image", prompt: "p" }).body).toEqual({
      prompt: "p",
      type: "image",
    });
    expect(failed(() => writeGenerationRequest(LUMA, { output: "video", prompt: "p" }))).toEqual([
      { kind: "required", path: "model" },
    ]);
    for (const output of ["image", "video"]) {
      expect(failed(() => writeGenerationRequest(LUMA, { output, model: "m" }))).toEqual([
        { kind: "required", path: "prompt" },
      ]);
    }
  });

  test("the start, and polls in every state, come back as they were", () => {
    taskTrip(LUMA, F.lumaStart, "start");
    for (const fixture of [
      F.lumaProcessing,
      F.lumaCompleted,
      F.lumaImageCompleted,
      F.lumaFailed,
      F.lumaModerated,
    ]) {
      taskTrip(LUMA, fixture, "get");
    }
    const states: [AiHttpResponse, string][] = [
      [F.lumaStart, "queued"],
      [F.lumaProcessing, "running"],
      [F.lumaCompleted, "succeeded"],
      [F.lumaFailed, "failed"],
    ];
    for (const [fixture, status] of states) {
      expect(readGenerationTask(LUMA, fixture).status).toBe(status);
    }
  });

  test("a generation reads as its task: the outputs of their types, and RFC 3339 times", () => {
    expect(readGenerationTask(LUMA, F.lumaCompleted)).toEqual({
      id: F.LUMA_ID,
      model: "ray-3.2",
      status: "succeeded",
      createdAt: 1577470279.117,
      outputs: [
        {
          type: "video",
          media: url(
            "https://storage.example.com/generations/d290f1ee/output.mp4?X-Amz-Expires=3600",
          ),
        },
      ],
      extensions: {
        [LUMA]: {
          type: "video",
          usage: { credits_charged: 40 },
          team: { id: "182bd5e5-6e1a-4fe4-a799-aa6d9a6ab26e", name: "Studio" },
          user_id: null,
        },
      },
    });
    expect(readGenerationTask(LUMA, F.lumaImageCompleted).outputs?.[1]).toEqual({
      type: "vendor",
      api: LUMA,
      value: { type: "exr", url: "https://storage.example.com/generations/d290f1ee/output.exr" },
    });
    const offset = readGenerationTask(LUMA, {
      status: 200,
      body: { ...(F.lumaStart.body as object), created_at: "2026-05-26T14:00:00+02:00" },
    });
    expect(offset.createdAt).toBe(1779796800);
    expect(writeGenerationTask(LUMA, offset).body).toMatchObject({
      created_at: "2026-05-26T12:00:00Z",
    });
  });

  test("a generation that moderation refused fails with content_filter, and back", () => {
    expect(readGenerationTask(LUMA, F.lumaModerated).error).toEqual({
      message: "Generation output was flagged by our content moderation system.",
      code: "content_moderated",
      type: "content_filter",
    });
    expect(readGenerationTask(LUMA, F.lumaFailed).error).toEqual({
      message: "Description of what went wrong",
      code: "generation_failed",
    });
    expect(
      writeGenerationTask(LUMA, {
        id: "1",
        status: "failed",
        createdAt: 0,
        error: { message: "refused", type: "content_filter" },
      }).body,
    ).toEqual({
      id: "1",
      state: "failed",
      created_at: "1970-01-01T00:00:00Z",
      output: [],
      failure_reason: "refused",
      failure_code: "content_moderated",
    });
  });

  test("a state it doesn't know stays in the extensions, and status wins over a stale one", () => {
    const fixture = {
      status: 200,
      body: { ...(F.lumaProcessing.body as object), state: "paused" },
    };
    const task = readGenerationTask(LUMA, fixture);
    expect(task.status).toBeUndefined();
    taskTrip(LUMA, fixture, "get");
    expect(writeGenerationTask(LUMA, { ...task, status: "succeeded" }).body).toMatchObject({
      state: "completed",
    });
  });

  test("tasks it can't hold fail, and a missing creation time is now", () => {
    const task: GenerationTask = { id: "1", status: "succeeded", createdAt: 0 };
    expect(failed(() => writeGenerationTask(LUMA, { ...task, status: "cancelled" }))).toEqual([
      { kind: "field", path: "status" },
    ]);
    for (const outputs of [
      [{ type: "video" as const, media: { ...png, mediaType: "video/mp4" } }],
      [{ type: "audio" as const, media: url("https://e.com/a.mp3") }],
    ]) {
      expect(codeOf(() => writeGenerationTask(LUMA, { ...task, outputs }))).toBe("AI_UNMAPPED");
    }
    const before = Date.now();
    const written = writeGenerationTask(LUMA, { id: "1", status: "queued" }, { answer: "start" });
    expect(written.status).toBe(201);
    const created = Date.parse((written.body as { created_at: string }).created_at);
    expect(created).toBeGreaterThanOrEqual(before - 1000);
    expect(created).toBeLessThanOrEqual(Date.now() + 1000);
  });

  test("a poll asks for the generation by its id, and Luma has no cancel", () => {
    expect(pollGeneration(LUMA, { id: F.LUMA_ID })).toEqual({
      method: "GET",
      prefix: "/v1",
      path: `/generations/${F.LUMA_ID}`,
    });
    for (const status of ["queued", "running", undefined]) {
      expect(cancelGeneration(LUMA, { id: F.LUMA_ID, status })).toBeUndefined();
    }
    expect(codeOf(() => pollGeneration(LUMA, {}))).toBe("AI_INVALID");
  });

  test("errors read with their status and code, and are written back as they were", () => {
    expect(codeOf(() => readGenerationTask(LUMA, F.lumaUnknownModel))).toBe("AI_INVALID");
    expect(readError(LUMA, F.lumaUnknownModel.body, 400)).toEqual({
      message: "Unknown model: super-model-v9",
      type: "invalid_request",
      status: 400,
    });
    expect(readError(LUMA, F.lumaArtifactModerated.body, 422)).toEqual({
      message: "Input artifact was rejected by moderation: <input id>",
      type: "content_filter",
      code: "USER.ARTIFACT.MODERATED",
      status: 422,
      extensions: {
        [LUMA]: {
          error: {
            user_message: "Input artifact was rejected by moderation: <input id>",
            retry: false,
            reason: "Input artifact was rejected by moderation: <input id>",
          },
        },
      },
    });
    const combination = { status: 422, body: { detail: "style manga needs a portrait ratio" } };
    for (const fixture of [
      F.lumaUnknownModel,
      F.lumaArtifactModerated,
      F.lumaUnavailable,
      combination,
    ]) {
      expect(writeError(LUMA, readError(LUMA, fixture.body, fixture.status))).toEqual(
        structuredClone(fixture),
      );
    }
    expect(writeError(LUMA, { message: "refused", type: "content_filter" })).toEqual({
      status: 422,
      body: { detail: "refused", error: { code: "USER.ARTIFACT.MODERATED" } },
    });
  });
});

// @doc docs/reference/ai.md#wan
describe("Wan on Alibaba Cloud Model Studio", () => {
  const base: GenerationRequest = { output: "video", model: "wan2.7-t2v", prompt: "p" };

  test("requests come back as they were, with their protocol headers", () => {
    for (const fixture of [
      F.wanText,
      F.wanFull,
      F.wanFrames,
      F.wanDriving,
      F.wanReferences,
      F.wanLegacy,
      F.wanUploaded,
      F.wanEdit,
    ]) {
      roundTrip(ALIBABA, fixture);
    }
  });

  // Alibaba's reference of Wan 2.7's video edits: "`video`: Required. The video to be edited.",
  // an item of input.media given by a public URL.
  test("a source is an item of the type video, by URL, as Alibaba's video edits take it", () => {
    expect(readGenerationRequest(ALIBABA, F.wanEdit).inputs).toEqual([
      {
        type: "video",
        role: "source",
        media: url(
          "https://help-static-aliyun-doc.aliyuncs.com/file-manage-files/zh-CN/20260403/nlspwm/T2VA_22.mp4",
        ),
      },
      {
        type: "image",
        role: "reference",
        media: url(
          "https://help-static-aliyun-doc.aliyuncs.com/file-manage-files/zh-CN/20260402/fwjpqf/wan2.7-videoedit-change-clothes.png",
        ),
      },
    ]);
    const source: GenerationInput = {
      type: "video",
      role: "source",
      media: url("https://e.com/v.mp4"),
    };
    expect(writeGenerationRequest(ALIBABA, { ...base, inputs: [source] }).body?.input).toEqual({
      prompt: "p",
      media: [{ type: "video", url: "https://e.com/v.mp4" }],
    });
    // A video as bytes has no item, and one as a data URL reads as a vendor item.
    expect(
      failed(() =>
        writeGenerationRequest(ALIBABA, {
          ...base,
          inputs: [{ ...source, media: { ...png, mediaType: "video/mp4" } }],
        }),
      ),
    ).toEqual([{ kind: "item", path: "inputs[0]" }]);
    const data = { type: "video", url: `data:video/mp4;base64,${F.PNG}` };
    expect(
      readGenerationRequest(ALIBABA, {
        method: "POST",
        path: "/services/aigc/video-generation/video-synthesis",
        body: { model: "wan2.7-videoedit", input: { prompt: "p", media: [data] } },
      }).inputs,
    ).toEqual([{ type: "vendor", api: ALIBABA, value: data }]);
  });

  // Alibaba's reference of Wan2.7-Video Editing: the one video item is "The video to be edited",
  // and its parameters list no audio.
  // @decision .agents/decisions/261206_070557-ai-audio-by-model-and-wan-edits.md#wan
  test("an item of the type video makes an edit, which reads with its operation and takes no audio", () => {
    const form = readGenerationRequest(ALIBABA, F.wanEdit);
    expect(form.operation).toBe("edit");
    expect(writeGenerationRequest(ALIBABA, form)).toEqual(F.wanEdit);
    const edit = (media: unknown[], parameters?: Record<string, unknown>): AiHttpRequest => ({
      ...F.wanEdit,
      body: {
        model: "wan2.7-videoedit",
        input: { prompt: "p", media },
        ...(parameters === undefined ? {} : { parameters }),
      },
    });
    // A video as a data URL is a vendor item of Wan's, which makes an edit too, and goes back.
    const data = edit([{ type: "video", url: `data:video/mp4;base64,${F.PNG}` }]);
    const vendor = readGenerationRequest(ALIBABA, data);
    expect(vendor.operation).toBe("edit");
    expect(vendor.inputs).toEqual([
      {
        type: "vendor",
        api: ALIBABA,
        value: { type: "video", url: `data:video/mp4;base64,${F.PNG}` },
      },
    ]);
    expect(writeGenerationRequest(ALIBABA, vendor)).toEqual(data);
    // An edit has no audio: the form's fails, and the body's stays in the extensions.
    expect(failed(() => writeGenerationRequest(ALIBABA, { ...form, audio: true }))).toEqual([
      { kind: "field", path: "audio" },
    ]);
    const audible = edit([{ type: "video", url: "https://e.com/v.mp4" }], { audio: true });
    const kept = readGenerationRequest(ALIBABA, audible);
    expect(kept.audio).toBeUndefined();
    expect(kept.extensions).toEqual({ [ALIBABA]: { parameters: { audio: true } } });
    expect(writeGenerationRequest(ALIBABA, kept)).toEqual(audible);
    // An extension, and an edit without a video, have no field; other requests keep their audio.
    expect(failed(() => writeGenerationRequest(ALIBABA, { ...form, operation: "extend" }))).toEqual(
      [{ kind: "field", path: "operation" }],
    );
    const plain: GenerationRequest = { output: "video", model: "wan2.6-t2v", prompt: "p" };
    expect(failed(() => writeGenerationRequest(ALIBABA, { ...plain, operation: "edit" }))).toEqual([
      { kind: "field", path: "operation" },
    ]);
    expect(writeGenerationRequest(ALIBABA, { ...plain, audio: true }).body).toMatchObject({
      parameters: { audio: true },
    });
  });

  // A Wan edit, read as an edit, converts as one: Kling's pages call base_video the video to be
  // edited, Seedance names its task, and BFL's flux-3-video and Runway take no edit's operation.
  // @decision .agents/decisions/261206_070557-ai-audio-by-model-and-wan-edits.md#wan
  // @decision .agents/decisions/261206_070557-ai-audio-by-model-and-wan-edits.md#klings-edits
  test("a Wan edit converts as an edit to Kling and Seedance, and fails at BFL's flux-3-video and at Runway", () => {
    const source =
      "https://help-static-aliyun-doc.aliyuncs.com/file-manage-files/zh-CN/20260403/nlspwm/T2VA_22.mp4";
    const kling = convertGenerationRequest(ALIBABA, "kling.videos", F.wanEdit);
    expect(kling.path).toBe("/omni-video/wan2.7-videoedit");
    expect((kling.body as { contents: unknown[] }).contents).toContainEqual({
      type: "base_video",
      url: source,
    });
    expect(convertGenerationRequest(ALIBABA, "ark.videos", F.wanEdit).body).toMatchObject({
      omni_reference_task_type: "edit",
    });
    const form = readGenerationRequest(ALIBABA, F.wanEdit);
    expect(
      failed(() => writeGenerationRequest("bfl.flux", { ...form, model: "flux-3-video" })),
    ).toContainEqual({ kind: "field", path: "operation" });
    expect(
      failed(() => writeGenerationRequest("runway.videos", { ...form, model: "aleph2" })),
    ).toContainEqual({ kind: "field", path: "operation" });
  });

  test("the fields of a request read as the mapping says", () => {
    expect(readGenerationRequest(ALIBABA, F.wanFull)).toEqual({
      output: "video",
      model: "wan3.0-video",
      prompt: "A detective walks through a rainy street at night",
      resolution: "1080p",
      aspectRatio: "auto",
      duration: 15,
      seed: 12345,
      audio: true,
      enhancePrompt: true,
      watermark: false,
      extensions: {
        [ALIBABA]: {
          input: {
            audio_url: "https://help-static-aliyun-doc.aliyuncs.com/file-manage-files/song.mp3",
          },
        },
      },
    });
    expect(readGenerationRequest(ALIBABA, F.wanText)).toMatchObject({
      prompt: "一只小猫在月光下奔跑",
      negativePrompt: "花朵",
      resolution: "720p",
      aspectRatio: "16:9",
    });
  });

  test("media read as inputs, and types the form doesn't know as vendor items", () => {
    expect(readGenerationRequest(ALIBABA, F.wanReferences).inputs).toEqual([
      {
        type: "image",
        role: "reference",
        media: url("https://help-static-aliyun-doc.aliyuncs.com/wan-r2v-object-girl.jpg"),
        extensions: {
          [ALIBABA]: {
            reference_voice: "https://help-static-aliyun-doc.aliyuncs.com/wan-r2v-girl-voice.mp3",
          },
        },
      },
      {
        type: "video",
        role: "reference",
        media: url("https://help-static-aliyun-doc.aliyuncs.com/wan-r2v-role2.mp4"),
        extensions: {
          [ALIBABA]: {
            reference_voice: "https://help-static-aliyun-doc.aliyuncs.com/wan-r2v-boy-voice.mp3",
          },
        },
      },
      {
        type: "audio",
        role: "reference",
        media: url("https://help-static-aliyun-doc.aliyuncs.com/tune.wav"),
      },
    ]);
    expect(readGenerationRequest(ALIBABA, F.wanFrames).inputs).toEqual([
      {
        type: "image",
        role: "first_frame",
        media: url("https://wanx.alicdn.com/material/20250318/first_frame.png"),
      },
      { type: "image", role: "last_frame", media: png },
    ]);
    expect(readGenerationRequest(ALIBABA, F.wanDriving).inputs?.[1]).toEqual({
      type: "vendor",
      api: ALIBABA,
      value: { type: "driving_audio", url: "https://help-static-aliyun-doc.aliyuncs.com/rap.mp3" },
    });
  });

  test("the older protocol stays in the extensions, so width and height fail", () => {
    expect(readGenerationRequest(ALIBABA, F.wanLegacy).extensions).toEqual({
      [ALIBABA]: {
        input: { img_url: "https://example.com/cat.png" },
        parameters: { size: "1280*720", shot_type: "multi" },
      },
    });
    expect(
      failed(() => writeGenerationRequest(ALIBABA, { ...base, width: 1280, height: 720 })),
    ).toEqual([
      { kind: "field", path: "width" },
      { kind: "field", path: "height" },
    ]);
    const written = writeGenerationRequest(
      ALIBABA,
      { ...base, width: 1280, height: 720 },
      {
        fallback: (item) =>
          item.path === "width" ? { raw: { parameters: { size: "1280*720" } } } : "drop",
      },
    );
    expect(written.body).toEqual({
      model: "wan2.7-t2v",
      input: { prompt: "p" },
      parameters: { size: "1280*720" },
    });
  });

  test("fields it has no field for fail or drop, through the fallback", () => {
    const { seen, fallback } = recorder();
    const request: GenerationRequest = {
      ...base,
      operation: "edit",
      count: 2,
      format: "video/mp4",
      background: "transparent",
      callbackUrl: "https://example.com/hook",
      quality: "high",
      userId: "user-42",
    };
    expect(codeOf(() => writeGenerationRequest(ALIBABA, request, { fallback }))).toBe(
      "AI_UNMAPPED",
    );
    expect(seen).toEqual([
      ["field", "operation", "fail"],
      ["field", "count", "fail"],
      ["field", "format", "fail"],
      ["field", "background", "fail"],
      ["field", "callbackUrl", "fail"],
      ["field", "quality", "drop"],
      ["field", "userId", "drop"],
    ]);
    expect(failed(() => writeGenerationRequest(ALIBABA, { ...base, duration: 2.5 }))).toEqual([
      { kind: "field", path: "duration" },
    ]);
    expect(failed(() => writeGenerationRequest(ALIBABA, { output: "video", prompt: "p" }))).toEqual(
      [{ kind: "required", path: "model" }],
    );
  });

  test("inputs it can't take fail, among them videos and audio as bytes", () => {
    for (const input of [
      { type: "video" as const, role: "reference", media: { ...png, mediaType: "video/mp4" } },
      { type: "audio" as const, role: "reference", media: { ...png, mediaType: "audio/wav" } },
      { type: "image" as const, role: "mask", media: png, maskMode: "white" as const },
      // A source goes by URL, as Alibaba's video edits take it.
      { type: "video" as const, role: "source", media: { ...png, mediaType: "video/mp4" } },
      {
        type: "image" as const,
        role: "reference",
        media: { type: "file" as const, id: "f", vendor: "minimax" },
      },
    ]) {
      expect(codeOf(() => writeGenerationRequest(ALIBABA, { ...base, inputs: [input] }))).toBe(
        "AI_UNMAPPED",
      );
    }
    expect(
      codeOf(() =>
        writeGenerationRequest(ALIBABA, {
          ...base,
          inputs: [{ type: "vendor", api: MINIMAX, value: { type: "text", text: "x" } }],
        }),
      ),
    ).toBe("AI_UNMAPPED");
  });

  test("the start, and polls in every status, come back as they were", () => {
    taskTrip(ALIBABA, F.wanStart, "start");
    const statuses: [AiHttpResponse, string][] = [
      [F.wanStart, "queued"],
      [F.wanRunning, "running"],
      [F.wanSucceeded, "succeeded"],
      [F.wanRewritten, "succeeded"],
      [F.wanFailed, "failed"],
      [F.wanInspected, "failed"],
      [F.wanCanceled, "cancelled"],
      [F.wanUnknown, "failed"],
    ];
    for (const [fixture, status] of statuses) {
      expect(readGenerationTask(ALIBABA, fixture).status).toBe(status);
      taskTrip(ALIBABA, fixture, "get");
    }
  });

  test("a poll reads as its task: the video, the rewritten prompt, and times in UTC+8", () => {
    expect(readGenerationTask(ALIBABA, F.wanSucceeded)).toEqual({
      id: "17ed7e50-00cf-4509-aea1-xxxxxx",
      status: "succeeded",
      createdAt: Date.parse("2026-08-06T02:01:35.452Z") / 1000,
      updatedAt: Date.parse("2026-08-06T02:13:33.838Z") / 1000,
      outputs: [
        {
          type: "video",
          media: url("https://dashscope-result-bj.oss-cn-beijing.aliyuncs.com/xxx/video.mp4"),
        },
      ],
      extensions: {
        [ALIBABA]: {
          request_id: "78c9b768-0285-996c-b682-xxxxxx",
          output: {
            scheduled_time: "2026-08-06 10:01:35.507",
            orig_prompt:
              "A golden retriever running on a sunny beach, waves crashing in the background, cinematic lighting",
          },
          usage: {
            served_model: "wan3.0-video",
            video_count: 1,
            duration: 5,
            SR: 480,
            output_video_duration: 5,
            input_video_duration: 0,
            fps: 30,
            ratio: "16:9",
          },
        },
      },
    });
    const rewritten = readGenerationTask(ALIBABA, F.wanRewritten).outputs?.[0];
    expect(rewritten).toMatchObject({
      revisedPrompt:
        "A small black cat looks up at the sky with curiosity, the camera rising slowly.",
    });
    expect(
      writeGenerationTask(ALIBABA, { id: "t", status: "running", createdAt: 1785981695.452 }).body,
    ).toEqual({
      output: { task_id: "t", task_status: "RUNNING", submit_time: "2026-08-06 10:01:35.452" },
    });
  });

  test("failures read with their code; moderation as content_filter, UNKNOWN as not_found", () => {
    expect(readGenerationTask(ALIBABA, F.wanFailed).error).toEqual({
      message: "The size is not match xxxxxx",
      code: "InvalidParameter",
    });
    expect(readGenerationTask(ALIBABA, F.wanInspected).error).toEqual({
      message: "Output data may contain inappropriate content.",
      code: "DataInspectionFailed",
      type: "content_filter",
    });
    const unknown = readGenerationTask(ALIBABA, F.wanUnknown);
    expect(unknown.error).toEqual({ message: "", type: "not_found" });
    expect(unknown.extensions?.[ALIBABA]?.output).toEqual({ task_status: "UNKNOWN" });
    // A task that another API didn't find is one that Alibaba doesn't know.
    expect(
      writeGenerationTask(ALIBABA, {
        id: "t",
        status: "failed",
        error: { message: "gone", type: "not_found" },
      }).body,
    ).toEqual({ output: { task_id: "t", task_status: "UNKNOWN", message: "gone" } });
    expect(
      writeGenerationTask(ALIBABA, {
        id: "t",
        status: "failed",
        error: { message: "refused", type: "content_filter" },
      }).body,
    ).toEqual({
      output: {
        task_id: "t",
        task_status: "FAILED",
        code: "DataInspectionFailed",
        message: "refused",
      },
    });
  });

  test("the vendor's own status goes back, and status wins over a stale one", () => {
    const unknown = readGenerationTask(ALIBABA, F.wanUnknown);
    expect(writeGenerationTask(ALIBABA, { ...unknown, status: "succeeded" }).body).toEqual({
      request_id: "a4de7c32-7057-9f82-8581-xxxxxx",
      output: { task_id: "502a00b1-19d9-4839-a82f-xxxxxx", task_status: "SUCCEEDED" },
    });
    const suspended = { status: 200, body: { output: { task_id: "t", task_status: "SUSPENDED" } } };
    const task = readGenerationTask(ALIBABA, suspended);
    expect(task.status).toBeUndefined();
    taskTrip(ALIBABA, suspended, "get");
  });

  test("tasks it can't hold fail, and details drop", () => {
    const video = { type: "video" as const, media: url("https://e.com/a.mp4") };
    const task: GenerationTask = { id: "t", status: "succeeded" };
    for (const outputs of [
      [video, video],
      [{ type: "image" as const, media: url("https://e.com/a.png") }],
      [{ type: "video" as const, media: { ...png, mediaType: "video/mp4" } }],
    ]) {
      expect(codeOf(() => writeGenerationTask(ALIBABA, { ...task, outputs }))).toBe("AI_UNMAPPED");
    }
    const { seen, fallback } = recorder();
    expect(
      writeGenerationTask(
        ALIBABA,
        {
          ...task,
          model: "wan2.7-t2v",
          outputs: [{ ...video, duration: 5 }],
          usage: { totalTokens: 1 },
        },
        { fallback },
      ).body,
    ).toEqual({
      output: { task_id: "t", task_status: "SUCCEEDED", video_url: "https://e.com/a.mp4" },
    });
    expect(seen).toEqual([
      ["field", "outputs[0].duration", "drop"],
      ["field", "model", "drop"],
      ["field", "usage", "drop"],
    ]);
  });

  test("a poll asks for the task by its id, and only a pending task is cancelled", () => {
    expect(pollGeneration(ALIBABA, { id: "0385dc79/x" })).toEqual({
      method: "GET",
      prefix: "/v1",
      path: "/tasks/0385dc79%2Fx",
    });
    expect(cancelGeneration(ALIBABA, { id: "0385dc79", status: "queued" })).toEqual({
      method: "POST",
      prefix: "/v1",
      path: "/tasks/0385dc79/cancel",
    });
    for (const status of ["running", "succeeded", "failed", "cancelled", undefined]) {
      expect(cancelGeneration(ALIBABA, { id: "0385dc79", status })).toBeUndefined();
    }
    expect(codeOf(() => cancelGeneration(ALIBABA, { status: "queued" }))).toBe("AI_INVALID");
  });

  test("errors read with their type and code, and are written back as they were", () => {
    expect(codeOf(() => readGenerationTask(ALIBABA, F.wanInvalidKey))).toBe("AI_INVALID");
    expect(readError(ALIBABA, F.wanInvalidKey.body, 401)).toEqual({
      message: "No API-key provided.",
      code: "InvalidApiKey",
      type: "authentication",
      status: 401,
      extensions: { [ALIBABA]: { request_id: "7438d53d-6eb8-4596-8835-xxxxxx" } },
    });
    expect(readError(ALIBABA, F.wanInspection.body, 400).type).toBe("content_filter");
    for (const fixture of [F.wanInvalidKey, F.wanInspection, F.wanThrottled]) {
      expect(writeError(ALIBABA, readError(ALIBABA, fixture.body, fixture.status))).toEqual(
        structuredClone(fixture),
      );
    }
    expect(writeError(ALIBABA, { message: "refused", type: "content_filter" })).toEqual({
      status: 400,
      body: { code: "DataInspectionFailed", message: "refused" },
    });
  });
});

describe("vendor values that name properties of Object.prototype", () => {
  test("map to nothing, and stay as they were", () => {
    const item = { type: "constructor", constructor: { url: "https://e.com/a.png" } };
    const minimax = readGenerationRequest(MINIMAX, {
      method: "POST",
      path: "/video_generation",
      body: { model: "m", content: [item], resolution: "768P", duration: 6 },
    });
    expect(minimax.inputs).toEqual([{ type: "vendor", api: MINIMAX, value: item }]);
    const media = { type: "__proto__", url: "https://e.com/a.png" };
    const wan = readGenerationRequest(ALIBABA, {
      method: "POST",
      path: "/services/aigc/video-generation/video-synthesis",
      body: { model: "m", input: { media: [media] } },
    });
    expect(wan.inputs).toEqual([{ type: "vendor", api: ALIBABA, value: media }]);
    const error = readError(
      MINIMAX,
      { type: "error", error: { type: "toString", message: "x" } },
      429,
    );
    expect(error.type).toBe("rate_limit");
    expect(
      writeError(ALIBABA, readError(ALIBABA, { code: "constructor", message: "x" }, 400)),
    ).toEqual({ status: 400, body: { code: "constructor", message: "x" } });
  });
});

describe("a conversion from MiniMax to Wan", () => {
  test("a request with frames becomes Wan's, its callback failing and MiniMax's fields dropping", () => {
    expect(failed(() => convertGenerationRequest(MINIMAX, ALIBABA, F.minimaxFrames))).toEqual([
      { kind: "field", path: "callbackUrl" },
    ]);
    const { seen, fallback } = recorder();
    const written = convertGenerationRequest(MINIMAX, ALIBABA, F.minimaxFrames, {
      fallback: (item) => (item.path === "callbackUrl" ? "drop" : fallback(item)),
    });
    expect(written).toEqual({
      method: "POST",
      prefix: "/v1",
      path: "/services/aigc/video-generation/video-synthesis",
      headers: { "x-dashscope-async": "enable" },
      body: {
        model: "MiniMax-H3-Max",
        input: {
          prompt:
            "Pull focus to the people in the background and add more steam to the ramen bowl.",
          media: [
            {
              type: "first_frame",
              url: "https://cdn.hailuoai.com/prod/hailuo_demo/inputs/first.png",
            },
            { type: "last_frame", url: `data:image/png;base64,${F.PNG}` },
          ],
        },
        parameters: {
          resolution: "768P",
          ratio: "adaptive",
          duration: 6,
          audio: true,
          watermark: true,
        },
      },
    });
    expect(seen).toEqual([
      ["extension", 'extensions["minimax.videos"].response_format', "drop"],
      ["extension", 'extensions["minimax.videos"].extra', "drop"],
    ]);
  });

  test("a poll becomes Wan's, its times in UTC+8", () => {
    expect(convertGenerationTask(MINIMAX, ALIBABA, F.minimaxSucceeded).body).toEqual({
      output: {
        task_id: F.MINIMAX_ID,
        task_status: "SUCCEEDED",
        submit_time: "2026-07-27 12:12:09.000",
        end_time: "2026-07-27 12:19:06.000",
        video_url:
          "https://video-product.cdn.minimax.io/inference_output/rollout/2026-07-27/6c68f487-4b33-48cb-8c92-1631f63f6682/output.mp4",
      },
    });
  });
});

describe("a conversion from Wan to MiniMax", () => {
  // MiniMax's reference: text-to-video "`ratio` is required and cannot be `adaptive`".
  test("text-to-video with the model's choice of ratio fails at MiniMax, and a fallback replaces it", () => {
    expect(failed(() => convertGenerationRequest(ALIBABA, MINIMAX, F.wanFull))).toEqual([
      { kind: "field", path: "aspectRatio" },
    ]);
    const written = convertGenerationRequest(ALIBABA, MINIMAX, F.wanFull, {
      fallback: (item) => (item.path === "aspectRatio" ? { replace: "16:9" } : undefined),
    });
    expect(written.body).toEqual({
      model: "wan3.0-video",
      content: [{ type: "text", text: "A detective walks through a rainy street at night" }],
      resolution: "1080P",
      duration: 15,
      ratio: "16:9",
      generate_audio: true,
      aigc_watermark: false,
    });
  });
});

describe("a conversion from Luma to Wan", () => {
  // Alibaba's reference of Wan2.7-Video Editing: "video: Required. The video to be edited."
  // @decision .agents/decisions/261206_070557-ai-audio-by-model-and-wan-edits.md#wan
  test("a video edit's source becomes Wan's item of the type video, which makes the edit's operation need no field", () => {
    const written = convertGenerationRequest(LUMA, ALIBABA, F.lumaEdit);
    expect(written.body).toEqual({
      model: "ray-3.2",
      input: {
        prompt: "Transform the scene into moonlit 35mm film footage",
        media: [{ type: "video", url: "https://example.com/source.mp4" }],
      },
      parameters: { resolution: "720P" },
    });
  });
});

// @doc docs/reference/ai.md#luma
describe("a conversion from OpenAI's Images API to Luma", () => {
  const edit: AiHttpRequest = {
    method: "POST",
    prefix: "/v1",
    path: "/images/edits",
    body: {
      model: "gpt-image-2",
      prompt: "Put the otter in a teacup",
      images: [
        { image_url: "https://example.com/otter.png" },
        { image_url: "https://example.com/cup.png" },
      ],
      output_format: "jpeg",
    },
  };

  // Luma's guides: "`image_ref` is not image editing".
  test("an edit's images guide a new image, unless the caller gives one the role of the source", () => {
    expect(convertGenerationRequest("openai.images", LUMA, edit).body).toEqual({
      model: "gpt-image-2",
      prompt: "Put the otter in a teacup",
      image_ref: [{ url: "https://example.com/otter.png" }, { url: "https://example.com/cup.png" }],
      output_format: "jpeg",
      type: "image",
    });
    const form = readGenerationRequest("openai.images", edit);
    const [otter, cup] = form.inputs as GenerationInput[];
    expect(
      writeGenerationRequest(LUMA, {
        ...form,
        inputs: [{ ...(otter as GenerationInput), role: "source" }, cup as GenerationInput],
      }).body,
    ).toEqual({
      model: "gpt-image-2",
      prompt: "Put the otter in a teacup",
      source: { url: "https://example.com/otter.png" },
      image_ref: [{ url: "https://example.com/cup.png" }],
      output_format: "jpeg",
      type: "image_edit",
    });
  });
});
