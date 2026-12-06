/**
 * Tests of `runway.videos` and `kling.videos`: round trips of their requests, starts, polls, and
 * errors; each line of their mappings; statuses and times; polls and cancels; what they have no
 * equivalent for; and a conversion from Kling's API to Runway's.
 *
 * @decision .agents/decisions/261128_063814-ai-generation-formats.md#tests
 * @decision .agents/decisions/261128_063814-ai-generation-formats.md#the-mappings
 * @decision .agents/decisions/261128_063814-ai-generation-formats.md#normalizations
 * @decision .agents/decisions/261128_063814-ai-generation-formats.md#what-fails-without-a-fallback
 * @decision .agents/decisions/261128_063814-ai-generation-formats.md#the-connector
 * @decision .agents/decisions/261205_223626-ai-mappings-after-the-vendor-check.md#runway
 * @decision .agents/decisions/261205_223626-ai-mappings-after-the-vendor-check.md#kling
 * @decision .agents/decisions/261205_223626-ai-mappings-after-the-vendor-check.md#tests
 */
import { describe, expect, test } from "bun:test";
import {
  type AiHttpRequest,
  type AiHttpResponse,
  cancelGeneration,
  convertGenerationRequest,
  type GenerationInput,
  type GenerationRequest,
  type GenerationTask,
  pollGeneration,
  readError,
  readGenerationRequest,
  readGenerationTask,
  type Unmapped,
  type VendorItem,
  writeError,
  writeGenerationRequest,
  writeGenerationTask,
} from "racku/ai";
import { RackError } from "../src/errors.ts";
import * as F from "./fixtures/ai/generation/runway-kling.ts";

const RUNWAY = "runway.videos";
const KLING = "kling.videos";
const HEADERS = { "x-runway-version": "2024-11-06" };

function codeOf(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    if (error instanceof RackError) return error.code;
    throw error;
  }
  return "none";
}

/** The items that failed a write, by kind and path. */
function failuresOf(run: () => unknown): { kind: string; path: string }[] {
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
function recorder(): { seen: Unmapped[]; fallback: (item: Unmapped) => undefined } {
  const seen: Unmapped[] = [];
  return {
    seen,
    fallback: (item) => {
      seen.push(item);
      return undefined;
    },
  };
}

function withBody(http: AiHttpRequest, body: Record<string, unknown>): AiHttpRequest {
  return { ...structuredClone(http), body };
}

function withData(http: AiHttpResponse, item: Record<string, unknown>): AiHttpResponse {
  const copy = structuredClone(http);
  (copy.body as Record<string, unknown>).data = [item];
  return copy;
}

const url = (value: string) => ({ type: "url" as const, url: value });
const png = () => ({
  type: "data" as const,
  data: Uint8Array.fromBase64(F.PNG),
  mediaType: "image/png",
});

// @doc docs/reference/ai.md#runway
describe("Runway's API", () => {
  test("every request comes back as it was", () => {
    for (const fixture of [
      F.runwayTextToVideo,
      F.runwayVeo,
      F.runwayGen,
      F.runwayReferences,
      F.runwayImageToVideo,
      F.runwayFrames,
      F.runwayImageReferences,
      F.runwayAleph,
      F.runwaySeedanceEdit,
    ]) {
      const form = readGenerationRequest(RUNWAY, fixture);
      expect(writeGenerationRequest(RUNWAY, form)).toEqual(structuredClone(fixture));
    }
  });

  test("the common fields read as the mapping says, and ratio holds pixels", () => {
    expect(readGenerationRequest(RUNWAY, F.runwayVeo)).toEqual({
      output: "video",
      model: "veo3.1",
      prompt: "A drone shot gliding over a coral reef at noon",
      negativePrompt: "blurry, low quality",
      width: 1920,
      height: 1080,
      duration: 8,
      audio: true,
      seed: 4294967295,
    });
    expect(readGenerationRequest(RUNWAY, F.runwayGen)).toMatchObject({
      format: "video/mp4",
      width: 720,
      height: 1280,
      extensions: { [RUNWAY]: { contentModeration: { publicFigureThreshold: "low" } } },
    });
  });

  test("references of three kinds read as references, and an upload as Runway's file", () => {
    const form = readGenerationRequest(RUNWAY, F.runwayReferences);
    expect(form.inputs).toEqual([
      { type: "image", role: "reference", media: url("https://example.com/hero.png") },
      {
        type: "image",
        role: "reference",
        media: { type: "file", id: "runway://uploads/hero-back", vendor: "runway" },
      },
      { type: "video", role: "reference", media: url("https://example.com/market.mp4") },
      { type: "audio", role: "reference", media: url("https://example.com/street.mp3") },
    ]);
    // A ratio of an aspect ratio, which Runway's partner models take, isn't pixels.
    expect(form.width).toBeUndefined();
    expect(form.resolution).toBe("768p");
    expect(form.extensions).toEqual({ [RUNWAY]: { ratio: "16:9" } });
  });

  test("a first frame alone is a string, and frames are a list with positions", () => {
    expect(readGenerationRequest(RUNWAY, F.runwayImageToVideo).inputs).toEqual([
      {
        type: "image",
        role: "first_frame",
        media: url(
          "https://upload.wikimedia.org/wikipedia/commons/8/85/Tour_Eiffel_Wikimedia_Commons_(cropped).jpg",
        ),
      },
    ]);
    expect(readGenerationRequest(RUNWAY, F.runwayFrames).inputs).toEqual([
      { type: "image", role: "first_frame", media: url("https://example.com/dawn.jpg") },
      { type: "image", role: "last_frame", media: png() },
    ]);
  });

  test("a source is videoUri or promptVideo, and what has no role of the form stays a vendor item", () => {
    const aleph = readGenerationRequest(RUNWAY, F.runwayAleph);
    expect(aleph.inputs).toEqual([
      { type: "video", role: "source", media: url("https://example.com/source.mp4") },
      {
        type: "vendor",
        api: RUNWAY,
        value: { keyframes: [{ uri: "https://example.com/snow-1.png", seconds: 2 }] },
      },
      {
        type: "vendor",
        api: RUNWAY,
        value: { keyframes: [{ uri: "https://example.com/snow-2.png", at: 0.5 }] },
      },
    ]);
    // ProRes is a format of Runway's own, which stays in the extensions with its profile.
    expect(aleph.format).toBeUndefined();
    expect(aleph.extensions?.[RUNWAY]).toEqual({
      outputFormat: "prores",
      proresProfile: "422 HQ",
      targetAspectRatio: "21:9",
      contentModeration: { publicFigureThreshold: "auto" },
    });
    const seedance = readGenerationRequest(RUNWAY, F.runwaySeedanceEdit);
    expect(seedance.format).toBe("video/quicktime");
    // Seedance takes its source as promptVideo, in the schema of Runway's OpenAPI document.
    expect(seedance.inputs?.[0]).toEqual({
      type: "video",
      role: "source",
      media: url("https://example.com/clip.mp4"),
    });
    expect(seedance.extensions).toEqual({ [RUNWAY]: { mode: "edit" } });
    expect(readGenerationRequest(RUNWAY, F.runwayImageReferences).inputs).toEqual([
      {
        type: "vendor",
        api: RUNWAY,
        value: { promptImage: [{ uri: "https://example.com/cat.png" }] },
      },
      {
        type: "vendor",
        api: RUNWAY,
        value: { promptImage: [{ uri: "https://example.com/sofa.png" }] },
      },
    ]);
  });

  // The schemas of each model in Runway's OpenAPI document, version 2024-11-06: the field of the
  // source in video_to_video, and the items of referenceVideos, which refuse other fields.
  // @doc docs/reference/ai.md#generation-normalizations
  test("the source and reference videos follow the model's family, as Runway's OpenAPI document has them", () => {
    const source: GenerationInput = {
      type: "video",
      role: "source",
      media: url("https://example.com/a.mp4"),
    };
    const reference: GenerationInput = {
      type: "video",
      role: "reference",
      media: url("https://example.com/m.mp4"),
    };
    const body = (model: string, input: GenerationInput) =>
      writeGenerationRequest(RUNWAY, { output: "video", model, prompt: "p", inputs: [input] }).body;
    for (const model of ["aleph2", "gemini_omni_flash_1.2", "kling_4", "kling_4_flash"]) {
      expect(body(model, source)).toEqual({
        model,
        promptText: "p",
        videoUri: "https://example.com/a.mp4",
      });
    }
    for (const model of ["seedance2_5", "hailuo3_lite", "klingO3_pro"]) {
      expect(body(model, source)).toEqual({
        model,
        promptText: "p",
        promptVideo: "https://example.com/a.mp4",
      });
    }
    for (const model of ["gemini_omni_flash_1.1", "kling_4", "kling_4_flash"]) {
      expect(body(model, reference)).toEqual({
        model,
        promptText: "p",
        referenceVideos: [{ uri: "https://example.com/m.mp4" }],
      });
    }
    for (const model of ["seedance2", "hailuo3", "wan3"]) {
      expect(body(model, reference)).toEqual({
        model,
        promptText: "p",
        referenceVideos: [{ type: "video", uri: "https://example.com/m.mp4" }],
      });
    }
    // Aleph takes no reference videos.
    expect(failuresOf(() => body("aleph2", reference))).toEqual([
      { kind: "item", path: "inputs[0]" },
    ]);
    // Both fields read as the source, and each request goes back in its family's fields.
    for (const fixture of [F.runwayKlingFlashEdit, F.runwayGeminiReferences]) {
      const form = readGenerationRequest(RUNWAY, fixture);
      expect(writeGenerationRequest(RUNWAY, form)).toEqual(structuredClone(fixture));
    }
    expect(readGenerationRequest(RUNWAY, F.runwayKlingFlashEdit).inputs).toEqual([
      { type: "video", role: "source", media: url("https://example.com/street.mp4") },
      { type: "video", role: "reference", media: url("https://example.com/motion.mp4") },
    ]);
    // A reference video with the type that the others take loses it for a family that refuses it.
    const typed = withBody(F.runwayGeminiReferences, {
      ...(F.runwayGeminiReferences.body as Record<string, unknown>),
      referenceVideos: [{ type: "video", uri: "https://example.com/dance.mp4" }],
    });
    expect(writeGenerationRequest(RUNWAY, readGenerationRequest(RUNWAY, typed)).body).toEqual(
      F.runwayGeminiReferences.body,
    );
  });

  test("the endpoint follows the inputs, and every request names the API's version", () => {
    const base: GenerationRequest = { output: "video", model: "gen4.5", prompt: "p" };
    const first = {
      type: "image" as const,
      role: "first_frame",
      media: url("https://example.com/a.png"),
    };
    const source = {
      type: "video" as const,
      role: "source",
      media: url("https://example.com/a.mp4"),
    };
    expect(writeGenerationRequest(RUNWAY, base)).toEqual({
      method: "POST",
      prefix: "/v1",
      path: "/text_to_video",
      headers: HEADERS,
      body: { model: "gen4.5", promptText: "p" },
    });
    expect(writeGenerationRequest(RUNWAY, { ...base, inputs: [first] }).path).toBe(
      "/image_to_video",
    );
    expect(writeGenerationRequest(RUNWAY, { ...base, inputs: [first, source] }).path).toBe(
      "/video_to_video",
    );
    // A request that names an endpoint its inputs don't call for goes to the one they do.
    const misplaced = withBody(
      { ...F.runwayImageToVideo, path: "/text_to_video" },
      {
        ...(F.runwayImageToVideo.body as Record<string, unknown>),
      },
    );
    expect(writeGenerationRequest(RUNWAY, readGenerationRequest(RUNWAY, misplaced)).path).toBe(
      "/image_to_video",
    );
  });

  test("fields that Runway adds are kept and go back, and a path of another API fails", () => {
    const body = { ...(F.runwayVeo.body as Record<string, unknown>), brandNew: { level: [1, 2] } };
    const form = readGenerationRequest(RUNWAY, withBody(F.runwayVeo, body));
    expect(form.extensions).toEqual({ [RUNWAY]: { brandNew: { level: [1, 2] } } });
    expect(writeGenerationRequest(RUNWAY, form).body).toEqual(body);
    // Empty lists hold no inputs, and go back as they came.
    const empty = withBody(F.runwayImageToVideo, {
      model: "gen4.5",
      promptImage: [],
      references: [],
    });
    const read = readGenerationRequest(RUNWAY, empty);
    expect(read.inputs).toBeUndefined();
    expect(writeGenerationRequest(RUNWAY, read)).toEqual(structuredClone(empty));
    expect(
      codeOf(() => readGenerationRequest(RUNWAY, { ...F.runwayVeo, path: "/video_upscale" })),
    ).toBe("AI_INVALID");
  });

  test("the normalizations: one first frame, tiers, and the type of reference videos", () => {
    const single = withBody(F.runwayImageToVideo, {
      model: "gen4.5",
      promptImage: [{ uri: "https://example.com/a.png", position: "first" }],
      resolution: "2K",
      referenceVideos: [{ uri: "https://example.com/motion.mp4" }],
    });
    expect(writeGenerationRequest(RUNWAY, readGenerationRequest(RUNWAY, single)).body).toEqual({
      model: "gen4.5",
      promptImage: "https://example.com/a.png",
      resolution: "2k",
      referenceVideos: [{ type: "video", uri: "https://example.com/motion.mp4" }],
    });
    // A first frame with fields of its own stays in the list, where they have a place.
    const extended = withBody(F.runwayImageToVideo, {
      model: "gen4.5",
      promptImage: [{ uri: "https://example.com/a.png", position: "first", crop: "center" }],
    });
    expect(writeGenerationRequest(RUNWAY, readGenerationRequest(RUNWAY, extended)).body).toEqual(
      extended.body,
    );
  });

  test("every answer comes back as it was: the starts and the polls in every status", () => {
    for (const fixture of [F.runwayStart, F.runwayStartWithCost]) {
      const task = readGenerationTask(RUNWAY, fixture);
      expect(writeGenerationTask(RUNWAY, task, { answer: "start" })).toEqual(
        structuredClone(fixture),
      );
    }
    for (const fixture of [
      F.runwayPending,
      F.runwayThrottled,
      F.runwayRunning,
      F.runwaySucceeded,
      F.runwayModerated,
      F.runwayFailed,
      F.runwayCancelled,
    ]) {
      const task = readGenerationTask(RUNWAY, fixture);
      expect(writeGenerationTask(RUNWAY, task)).toEqual(structuredClone(fixture));
    }
  });

  test("every status reads as the mapping says, and a start without one is queued", () => {
    const statuses = [
      [F.runwayStart, "queued"],
      [F.runwayPending, "queued"],
      [F.runwayThrottled, "queued"],
      [F.runwayRunning, "running"],
      [F.runwaySucceeded, "succeeded"],
      [F.runwayModerated, "failed"],
      [F.runwayCancelled, "cancelled"],
    ] as const;
    for (const [fixture, status] of statuses) {
      expect(readGenerationTask(RUNWAY, fixture).status).toBe(status);
    }
    expect(readGenerationTask(RUNWAY, F.runwayStartWithCost)).toEqual({
      id: "17f20503-6c24-4c16-946b-35dbbce2af2f",
      status: "queued",
      extensions: { [RUNWAY]: { estimatedCost: { credits: 40 } } },
    });
  });

  test("THROTTLED is kept, and the status wins over a stale value", () => {
    const throttled = readGenerationTask(RUNWAY, F.runwayThrottled);
    expect(throttled.extensions?.[RUNWAY]?.status).toBe("THROTTLED");
    const pending = readGenerationTask(RUNWAY, F.runwayPending);
    expect(pending.extensions).toBeUndefined();
    const running = writeGenerationTask(RUNWAY, { ...throttled, status: "running" });
    expect((running.body as Record<string, unknown>).status).toBe("RUNNING");
    const start = writeGenerationTask(RUNWAY, throttled, { answer: "start" });
    expect(start.body).toEqual({
      id: "17f20503-6c24-4c16-946b-35dbbce2af2f",
      estimatedCost: { credits: 40 },
    });
  });

  test("a status that the reader doesn't know is left out, and goes back unchanged", () => {
    const paused = { ...(F.runwayPending.body as Record<string, unknown>), status: "PAUSED" };
    const task = readGenerationTask(RUNWAY, { status: 200, body: paused });
    expect(task.status).toBeUndefined();
    expect(task.extensions).toEqual({ [RUNWAY]: { status: "PAUSED" } });
    expect(writeGenerationTask(RUNWAY, task).body).toEqual(paused);
  });

  test("times are ISO 8601 both ways, and a poll's answer always has createdAt", () => {
    const task = readGenerationTask(RUNWAY, F.runwaySucceeded);
    expect(task.createdAt).toBe(1719517772.335);
    expect(task.outputs).toEqual([
      { type: "video", media: url("https://dnznrvs05pmza.cloudfront.net/output.mp4?_jwt=...") },
    ]);
    const offset = { ...(F.runwayPending.body as Record<string, unknown>) };
    offset.createdAt = "2024-06-27T21:49:32.334+02:00";
    const read = readGenerationTask(RUNWAY, { status: 200, body: offset });
    expect(read.createdAt).toBe(1719517772.334);
    expect((writeGenerationTask(RUNWAY, read).body as Record<string, unknown>).createdAt).toBe(
      "2024-06-27T19:49:32.334Z",
    );
    const before = Date.now();
    const filled = writeGenerationTask(RUNWAY, { id: "t", status: "queued" }).body as {
      createdAt: string;
    };
    expect(Date.parse(filled.createdAt)).toBeGreaterThanOrEqual(before - 1000);
  });

  test("failures read as errors, moderation as content_filter", () => {
    expect(readGenerationTask(RUNWAY, F.runwayModerated)).toMatchObject({
      status: "failed",
      error: {
        message: "The prompt was rejected by content moderation.",
        code: "SAFETY.INPUT.TEXT",
        type: "content_filter",
      },
      extensions: { [RUNWAY]: { cost: { credits: 40 } } },
    });
    const failed = readGenerationTask(RUNWAY, F.runwayFailed);
    expect(failed.error).toEqual({ message: "An unexpected error occurred." });
    expect(failed.extensions?.[RUNWAY]).toEqual({ cost: { credits: 0 }, failureCode: null });
    expect(readGenerationTask(RUNWAY, F.runwayRunning).progress).toBe(0.42);
  });

  test("polls name the version, and cancels go only to tasks that haven't ended", () => {
    const task = readGenerationTask(RUNWAY, F.runwayStart);
    expect(pollGeneration(RUNWAY, task)).toEqual({
      method: "GET",
      prefix: "/v1",
      path: "/tasks/17f20503-6c24-4c16-946b-35dbbce2af2f",
      headers: HEADERS,
    });
    expect(pollGeneration(RUNWAY, { id: "a/b?c" })?.path).toBe("/tasks/a%2Fb%3Fc");
    expect(codeOf(() => pollGeneration(RUNWAY, { status: "queued" }))).toBe("AI_INVALID");
    for (const status of ["queued", "running"]) {
      expect(cancelGeneration(RUNWAY, { id: "t-1", status })).toEqual({
        method: "DELETE",
        prefix: "/v1",
        path: "/tasks/t-1",
        headers: HEADERS,
      });
    }
    // Runway's DELETE would delete these, outputs included.
    for (const status of ["succeeded", "failed", "cancelled", undefined]) {
      expect(
        cancelGeneration(RUNWAY, { id: "t-1", ...(status ? { status } : {}) }),
      ).toBeUndefined();
    }
    expect(codeOf(() => cancelGeneration(RUNWAY, { status: "running" }))).toBe("AI_INVALID");
  });

  // @doc docs/reference/ai.md#errors-of-the-generation-apis
  test("errors read and go back with their status, and content_filter is a 400", () => {
    expect(codeOf(() => readGenerationTask(RUNWAY, F.runwayError))).toBe("AI_INVALID");
    const error = readError(RUNWAY, F.runwayError.body, 400);
    expect(error).toEqual({
      message: "Validation of body failed",
      type: "invalid_request",
      status: 400,
      extensions: {
        [RUNWAY]: { docUrl: F.runwayError.body.docUrl, issues: F.runwayError.body.issues },
      },
    });
    expect(writeError(RUNWAY, error)).toEqual({ status: 400, body: F.runwayError.body });
    const shedding = readError(RUNWAY, { error: "Runway is shedding load" }, 502);
    expect(shedding.type).toBe("server");
    expect(writeError(RUNWAY, shedding).status).toBe(502);
    expect(readError(RUNWAY, { error: "Too many requests" }, 429).type).toBe("rate_limit");
    expect(writeError(RUNWAY, { message: "blocked", type: "content_filter" })).toEqual({
      status: 400,
      body: { error: "blocked" },
    });
  });

  // @doc docs/reference/ai.md#errors-of-the-generation-apis
  // The reason of a 400 in Runway's OpenAPI document, whose values that begin with SAFETY. and
  // INPUT_PREPROCESSING.SAFETY. are its moderation's.
  test("a 400 whose reason is moderation's reads as content_filter with the reason as its code, and goes back", () => {
    const refused = readError(RUNWAY, F.runwaySafetyError.body, 400);
    expect(refused).toEqual({
      message: "The prompt was rejected by content moderation.",
      code: "SAFETY.INPUT.TEXT",
      type: "content_filter",
      status: 400,
      extensions: { [RUNWAY]: { docUrl: "https://docs.dev.runwayml.com/api" } },
    });
    expect(writeError(RUNWAY, refused)).toEqual({ status: 400, body: F.runwaySafetyError.body });
    const preprocessing = readError(
      RUNWAY,
      { error: "The image was rejected.", reason: "INPUT_PREPROCESSING.SAFETY.IMAGE" },
      400,
    );
    expect(preprocessing.type).toBe("content_filter");
    expect(preprocessing.code).toBe("INPUT_PREPROCESSING.SAFETY.IMAGE");
    // Other reasons, and a reason with another status, stay Runway's own.
    const sunset = readError(RUNWAY, F.runwaySunsetError.body, 400);
    expect(sunset).toEqual({
      message: "The model has reached its sunset date.",
      type: "invalid_request",
      status: 400,
      extensions: { [RUNWAY]: { reason: "DEPRECATED_MODEL", reasonCode: "sunset" } },
    });
    expect(writeError(RUNWAY, sunset)).toEqual({ status: 400, body: F.runwaySunsetError.body });
    expect(readError(RUNWAY, F.runwaySafetyError.body, 422).type).toBe("invalid_request");
    // Kling's moderation has no reason of Runway's, and Runway's reaches Kling as its moderation.
    const kling = readError(KLING, F.klingContentError.body, 400);
    expect(writeError(RUNWAY, kling)).toEqual({ status: 400, body: { error: kling.message } });
    expect(writeError(KLING, refused)).toMatchObject({
      status: 400,
      body: { code: 1301, message: refused.message },
    });
  });
});

describe("what Runway's API has no equivalent for", () => {
  const base: GenerationRequest = { output: "video", model: "gen4.5", prompt: "p" };

  // @doc docs/reference/ai.md#generation-what-fails-without-a-fallback
  test("fields without a field fail or drop with their defaults, through the fallback", () => {
    const { seen, fallback } = recorder();
    const request: GenerationRequest = {
      ...base,
      operation: "edit",
      count: 2,
      aspectRatio: "16:9",
      background: "transparent",
      watermark: true,
      callbackUrl: "https://example.com/hook",
      quality: "high",
      enhancePrompt: true,
      userId: "u-1",
      extensions: { [KLING]: { options: { external_task_id: "x" } } },
    };
    expect(codeOf(() => writeGenerationRequest(RUNWAY, request, { fallback }))).toBe("AI_UNMAPPED");
    expect(seen.map(({ kind, path, otherwise }) => [kind, path, otherwise])).toEqual([
      ["field", "operation", "fail"],
      ["field", "count", "fail"],
      ["field", "aspectRatio", "fail"],
      ["field", "background", "fail"],
      ["field", "watermark", "fail"],
      ["field", "callbackUrl", "fail"],
      ["field", "quality", "drop"],
      ["field", "enhancePrompt", "drop"],
      ["field", "userId", "drop"],
      ["extension", 'extensions["kling.videos"].options', "drop"],
    ]);
    const kept = writeGenerationRequest(
      RUNWAY,
      { ...base, count: 1, watermark: false, background: "opaque", quality: "high", seed: 3 },
      { fallback },
    );
    expect(kept.body).toEqual({ model: "gen4.5", promptText: "p", seed: 3 });
  });

  test("a model is required, an output of images and a format of Runway's lack fail", () => {
    expect(
      failuresOf(() => writeGenerationRequest(RUNWAY, { output: "video", prompt: "p" })),
    ).toEqual([{ kind: "required", path: "model" }]);
    expect(
      failuresOf(() =>
        writeGenerationRequest(RUNWAY, { ...base, output: "image", format: "image/png" }),
      ),
    ).toEqual([
      { kind: "field", path: "output" },
      { kind: "field", path: "format" },
    ]);
  });

  test("inputs that Runway can't take fail, and a fallback's raw value takes their place", () => {
    const image = url("https://example.com/a.png");
    const style = { type: "image" as const, role: "style", media: image };
    // An item of a type that a later version of the form may add, which the schema accepts.
    const later = { type: "mesh", media: image } as unknown as GenerationInput;
    const inputs: NonNullable<GenerationRequest["inputs"]> = [
      { type: "image" as const, role: "mask", media: image, maskMode: "white" as const },
      style,
      { type: "image" as const, role: "source", media: image },
      { type: "audio" as const, role: "first_frame", media: url("https://example.com/a.mp3") },
      { type: "image" as const, role: "reference", media: { type: "text" as const, text: "t" } },
      {
        type: "image" as const,
        role: "reference",
        media: { type: "file" as const, id: "f", vendor: "openai" },
      },
      { type: "vendor" as const, api: KLING, value: { type: "voice", voice_id: "v" } },
      later,
      { type: "video" as const, role: "source", media: url("https://example.com/1.mp4") },
      { type: "video" as const, role: "source", media: url("https://example.com/2.mp4") },
    ];
    expect(
      failuresOf(() => writeGenerationRequest(RUNWAY, { ...base, inputs })).map((f) => f.path),
    ).toEqual([
      "inputs[0]",
      "inputs[1]",
      "inputs[2]",
      "inputs[3]",
      "inputs[4]",
      "inputs[5]",
      "inputs[6]",
      "inputs[7]",
      "inputs[9]",
    ]);
    const written = writeGenerationRequest(
      RUNWAY,
      { ...base, inputs: [style] },
      { fallback: () => ({ raw: { references: [{ uri: "https://example.com/a.png" }] } }) },
    );
    expect(written.body).toEqual({
      model: "gen4.5",
      promptText: "p",
      references: [{ uri: "https://example.com/a.png" }],
    });
  });

  test("answers hold URLs of videos: other outputs fail, text drops, and so do usage and times", () => {
    const task: GenerationTask = {
      id: "t",
      status: "succeeded",
      createdAt: 1,
      updatedAt: 2,
      usage: { totalTokens: 3 },
      outputs: [
        { type: "text", text: "done" },
        {
          type: "video",
          media: url("https://example.com/v.mp4"),
          duration: 5,
          width: 1280,
          height: 720,
        },
      ],
    };
    const { seen, fallback } = recorder();
    expect(writeGenerationTask(RUNWAY, task, { fallback }).body).toEqual({
      id: "t",
      status: "SUCCEEDED",
      createdAt: "1970-01-01T00:00:01Z",
      output: ["https://example.com/v.mp4"],
    });
    expect(seen.map(({ path, otherwise }) => [path, otherwise])).toEqual([
      ["outputs[0]", "drop"],
      ["outputs[1].width", "drop"],
      ["outputs[1].height", "drop"],
      ["outputs[1].duration", "drop"],
      ["updatedAt", "drop"],
      ["usage", "drop"],
    ]);
    const bytes = { type: "data" as const, data: new Uint8Array([1]), mediaType: "video/mp4" };
    expect(
      failuresOf(() =>
        writeGenerationTask(RUNWAY, {
          status: "succeeded",
          outputs: [
            { type: "image", media: url("https://example.com/a.png") },
            { type: "video", media: bytes },
          ],
        }),
      ),
    ).toEqual([
      { kind: "required", path: "id" },
      { kind: "item", path: "outputs[0]" },
      { kind: "item", path: "outputs[1]" },
    ]);
    expect(failuresOf(() => writeGenerationTask(RUNWAY, { id: "t" }))).toEqual([
      { kind: "required", path: "status" },
    ]);
  });

  test("a start says only that a task is queued, so other statuses and outputs fail", () => {
    expect(
      failuresOf(() =>
        writeGenerationTask(
          RUNWAY,
          {
            id: "t",
            status: "succeeded",
            outputs: [{ type: "video", media: url("https://example.com/v.mp4") }],
          },
          { answer: "start" },
        ),
      ),
    ).toEqual([
      { kind: "field", path: "status" },
      { kind: "item", path: "outputs[0]" },
    ]);
    expect(
      writeGenerationTask(RUNWAY, { id: "t", status: "queued", createdAt: 5 }, { answer: "start" }),
    ).toEqual({ status: 200, body: { id: "t" } });
  });
});

// @doc docs/reference/ai.md#kling
describe("Kling's API", () => {
  test("every request comes back as it was", () => {
    for (const fixture of [
      F.klingTextToVideo,
      F.klingImageToVideo,
      F.klingKeyframes,
      F.klingFrames,
      F.klingOmni,
      F.klingEdit,
      F.klingVoice,
      F.klingOriginalSound,
    ]) {
      const form = readGenerationRequest(KLING, fixture);
      expect(writeGenerationRequest(KLING, form)).toEqual(structuredClone(fixture));
    }
  });

  test("the model is in the path, and settings and options read as the mapping says", () => {
    expect(readGenerationRequest(KLING, F.klingTextToVideo)).toEqual({
      output: "video",
      model: "kling-4.0",
      prompt:
        "A girl sat on the train, looking out the window with a melancholic expression, her head swaying with the train.",
      duration: 10,
      resolution: "1080p",
      aspectRatio: "16:9",
      callbackUrl: "https://xxx/callback",
      watermark: false,
      extensions: { [KLING]: { options: { external_task_id: "" } } },
    });
    const omni = readGenerationRequest(KLING, F.klingOmni);
    expect(omni.aspectRatio).toBe("auto");
    expect(omni.prompt).toStartWith("Reference the camera path");
    const sound = readGenerationRequest(KLING, F.klingOriginalSound);
    expect(sound.audio).toBeUndefined();
    expect(sound.watermark).toBe(true);
    expect(sound.callbackUrl).toBe("https://example.com/kling");
    expect(sound.extensions).toEqual({
      [KLING]: { settings: { audio: "original", multi_shot: true } },
    });
    expect(readGenerationRequest(KLING, F.klingFrames).audio).toBe(true);
    // A value reads as audio only where the writer writes it back for the path's endpoint and
    // model: Kling 4.0's text to video lists no settings.audio, and Kling 2.6's lists off.
    // @decision .agents/decisions/261206_070557-ai-audio-by-model-and-wan-edits.md#klings-audio
    const off = withBody(F.klingTextToVideo, { prompt: "p", settings: { audio: "off" } });
    expect(readGenerationRequest(KLING, off).audio).toBeUndefined();
    expect(readGenerationRequest(KLING, off).extensions).toEqual({
      [KLING]: { settings: { audio: "off" } },
    });
    const silent = { ...off, path: "/text-to-video/kling-2.6" };
    expect(readGenerationRequest(KLING, silent).audio).toBe(false);
  });

  test("contents read as inputs with their ids, and other items as vendor items", () => {
    expect(readGenerationRequest(KLING, F.klingKeyframes).inputs).toEqual([
      {
        type: "image",
        role: "first_frame",
        media: url(
          "https://p2-kling.klingai.com/kcdn/cdn-kcdn112452/kling-qa-test/file_size/person-ref-pad-2x3-2MB.jpg",
        ),
        extensions: { [KLING]: { id: "image_1" } },
      },
      {
        type: "vendor",
        api: KLING,
        value: {
          type: "middle_frame",
          url: "https://p4-kling.klingai.com/kcdn/cdn-kcdn112452/chrome-plugin-upload/2026-10-13/1791892036356.caca59ef0c55e171.png",
          id: "image_2",
        },
      },
      {
        type: "image",
        role: "last_frame",
        media: url(
          "https://p2-kling.klingai.com/kcdn/cdn-kcdn112452/chrome-plugin-upload/2026-10-13/1791892087071.f32f7a727b1832bf.png",
        ),
        extensions: { [KLING]: { id: "image_3" } },
      },
    ]);
    expect(readGenerationRequest(KLING, F.klingFrames).inputs?.[0]).toEqual({
      type: "image",
      role: "first_frame",
      media: png(),
      extensions: { [KLING]: { id: "start" } },
    });
    const omni = readGenerationRequest(KLING, F.klingOmni).inputs ?? [];
    expect(
      omni.map((input) => ("role" in input ? `${input.type} ${input.role}` : "vendor")),
    ).toEqual(["video reference", "image reference", "image reference"]);
    expect(readGenerationRequest(KLING, F.klingEdit).inputs).toEqual([
      {
        type: "video",
        role: "source",
        media: url(
          "https://p2-kling.klingai.com/kcdn/cdn-kcdn112452/kling-tob-release-note/ch12_5_guitar_foreground_source.mp4",
        ),
        extensions: { [KLING]: { id: "Video1" } },
      },
    ]);
    expect(readGenerationRequest(KLING, F.klingVoice).inputs?.[1]).toEqual({
      type: "vendor",
      api: KLING,
      value: { type: "voice", voice_id: "829837252279803904", id: "1" },
    });
  });

  // Kling 4.0's page of omni video: "The id field is required when multiple middle_frame or
  // refer_image inputs are provided."
  // @doc docs/reference/ai.md#generation-normalizations
  test("several references get the ids image_1, image_2, and so on, skipping the ids that others hold", () => {
    const reference = (name: string, id?: string): GenerationInput => ({
      type: "image",
      role: "reference",
      media: url(`https://example.com/${name}.png`),
      ...(id === undefined ? {} : { extensions: { [KLING]: { id } } }),
    });
    const contents = (inputs: GenerationInput[]): unknown =>
      (
        writeGenerationRequest(KLING, { output: "video", model: "kling-4.0", prompt: "p", inputs })
          .body as { contents: unknown[] }
      ).contents;
    expect(contents([reference("a"), reference("b")])).toEqual([
      { type: "prompt", text: "p" },
      { type: "refer_image", url: "https://example.com/a.png", id: "image_1" },
      { type: "refer_image", url: "https://example.com/b.png", id: "image_2" },
    ]);
    const first: GenerationInput = {
      type: "image",
      role: "first_frame",
      media: url("https://example.com/f.png"),
      extensions: { [KLING]: { id: "image_1" } },
    };
    expect(contents([first, reference("a"), reference("b", "image_3"), reference("c")])).toEqual([
      { type: "prompt", text: "p" },
      { type: "first_frame", url: "https://example.com/f.png", id: "image_1" },
      { type: "refer_image", url: "https://example.com/a.png", id: "image_2" },
      { type: "refer_image", url: "https://example.com/b.png", id: "image_3" },
      { type: "refer_image", url: "https://example.com/c.png", id: "image_4" },
    ]);
    // One reference needs no id.
    expect(contents([reference("a")])).toEqual([
      { type: "prompt", text: "p" },
      { type: "refer_image", url: "https://example.com/a.png" },
    ]);
    // Runway's references, which have no ids, reach Kling 4.0 with them.
    const runway = withBody(F.runwayTextToVideo, {
      model: "kling-4.0",
      promptText: "p",
      references: [{ uri: "https://example.com/a.png" }, { uri: "https://example.com/b.png" }],
    });
    expect(convertGenerationRequest(RUNWAY, KLING, runway)).toEqual({
      method: "POST",
      path: "/omni-video/kling-4.0",
      body: {
        contents: [
          { type: "prompt", text: "p" },
          { type: "refer_image", url: "https://example.com/a.png", id: "image_1" },
          { type: "refer_image", url: "https://example.com/b.png", id: "image_2" },
        ],
      },
    });
  });

  // Kling's pages of each model, by endpoint: their row settings.audio, or none, as the decision's
  // table holds them.
  // @doc docs/reference/ai.md#generation-what-fails-without-a-fallback
  // @decision .agents/decisions/261206_070557-ai-audio-by-model-and-wan-edits.md#klings-audio
  test("audio follows the values that the page of the endpoint and the model lists, and a pair that the table lacks takes native and no off", () => {
    const frame: GenerationInput = {
      type: "image",
      role: "first_frame",
      media: url("https://example.com/a.png"),
    };
    const base: GenerationInput = {
      type: "video",
      role: "source",
      media: url("https://example.com/a.mp4"),
    };
    const inputs = { "text-to-video": [], "image-to-video": [frame], "omni-video": [base] };
    type Endpoint = keyof typeof inputs;
    const write = (endpoint: Endpoint, model: string, audio: boolean) =>
      writeGenerationRequest(KLING, {
        output: "video",
        model,
        prompt: "p",
        audio,
        inputs: inputs[endpoint],
      });
    // The endpoint, the model, and whether it takes native and off.
    const pairs: [Endpoint, string, boolean, boolean][] = [
      ["text-to-video", "kling-2.6", true, true],
      ["image-to-video", "kling-2.6", true, true],
      ["text-to-video", "kling-3.0", true, true],
      ["image-to-video", "kling-3.0", true, true],
      ["omni-video", "kling-3.0-omni", true, true],
      ["omni-video", "kling-o1", false, true],
      ["omni-video", "kling-4.0", true, false],
      ["omni-video", "kling-4.0-flash", true, false],
      ...["kling-4.0", "kling-4.0-flash", "kling-3.0-turbo", "kling-2.5-turbo"].flatMap(
        (model): [Endpoint, string, boolean, boolean][] => [
          ["text-to-video", model, false, false],
          ["image-to-video", model, false, false],
        ],
      ),
      // Pairs that the table lacks take native, as before, and no off, as the vendor check has it.
      ["text-to-video", "kling-9.0", true, false],
      ["omni-video", "kling-2.6", true, false],
    ];
    for (const [endpoint, model, native, off] of pairs) {
      for (const [audio, takes, sound] of [
        [true, native, "native"],
        [false, off, "off"],
      ] as const) {
        if (takes) {
          const written = write(endpoint, model, audio);
          expect(written.path).toBe(`/${endpoint}/${model}`);
          expect(written.body).toMatchObject({ settings: { audio: sound } });
        } else {
          expect(failuresOf(() => write(endpoint, model, audio))).toEqual([
            { kind: "field", path: "audio" },
          ]);
        }
      }
    }
    // A fallback that drops the value writes no field.
    expect(
      writeGenerationRequest(
        KLING,
        { output: "video", model: "kling-4.0", prompt: "p", audio: false },
        { fallback: () => "drop" },
      ).body,
    ).toEqual({ prompt: "p" });
    // Veo 3.1 without sound, through Runway, reaches Kling with a value that it can't take.
    expect(failuresOf(() => convertGenerationRequest(RUNWAY, KLING, F.runwayFrames))).toEqual([
      { kind: "field", path: "audio" },
      { kind: "field", path: "width" },
      { kind: "field", path: "height" },
    ]);
  });

  // The table is read at the endpoint that the path gets, which Kling's own items choose too: an
  // element makes an omni video, and a middle frame alone a video of images.
  // @decision .agents/decisions/261206_070557-ai-audio-by-model-and-wan-edits.md#klings-audio
  test("the table is read at the endpoint that the contents choose, Kling's own items among them", () => {
    const element: VendorItem = {
      type: "vendor",
      api: KLING,
      value: { type: "element", element_id: "e-1" },
    };
    const middle: VendorItem = {
      type: "vendor",
      api: KLING,
      value: { type: "middle_frame", url: "https://example.com/m.png" },
    };
    const base = { output: "video" as const, prompt: "p", audio: true };
    const omni = writeGenerationRequest(KLING, { ...base, model: "kling-4.0", inputs: [element] });
    expect(omni.path).toBe("/omni-video/kling-4.0");
    expect(omni.body).toMatchObject({ settings: { audio: "native" } });
    expect(
      failuresOf(() =>
        writeGenerationRequest(KLING, { ...base, model: "kling-4.0", inputs: [middle] }),
      ),
    ).toEqual([{ kind: "field", path: "audio" }]);
    const frames = writeGenerationRequest(KLING, {
      ...base,
      model: "kling-2.6",
      audio: false,
      inputs: [middle],
    });
    expect(frames.path).toBe("/image-to-video/kling-2.6");
    expect(frames.body).toMatchObject({ settings: { audio: "off" } });
  });

  // @decision .agents/decisions/261206_070557-ai-audio-by-model-and-wan-edits.md#klings-audio
  test("a value of settings.audio that the writer wouldn't write back stays in the extensions, and goes back as it came", () => {
    const refer = { type: "refer_image", url: "https://example.com/a.png" };
    for (const [path, body] of [
      ["/text-to-video/kling-4.0", { prompt: "p", settings: { audio: "native" } }],
      ["/text-to-video/kling-9.0", { prompt: "p", settings: { audio: "off" } }],
      [
        "/omni-video/kling-4.0",
        { contents: [{ type: "prompt", text: "p" }, refer], settings: { audio: "off" } },
      ],
    ] as const) {
      const http = { ...withBody(F.klingTextToVideo, body), path };
      const form = readGenerationRequest(KLING, http);
      expect(form.audio).toBeUndefined();
      expect(writeGenerationRequest(KLING, form)).toEqual(http);
    }
  });

  // Kling's pages of 4.0 and 4.0 Flash: "base_video is a video to be edited"; of 3.0 Omni: "When
  // base video is used as a video to be edited".
  // @decision .agents/decisions/261206_070557-ai-audio-by-model-and-wan-edits.md#klings-edits
  test("an edit of a base_video needs no field, and an extension, or an edit without one, fails", () => {
    const source: GenerationInput = {
      type: "video",
      role: "source",
      media: url("https://example.com/a.mp4"),
    };
    const edit: GenerationRequest = {
      output: "video",
      model: "kling-4.0",
      prompt: "p",
      operation: "edit",
      inputs: [source],
    };
    expect(writeGenerationRequest(KLING, edit)).toEqual({
      method: "POST",
      path: "/omni-video/kling-4.0",
      body: {
        contents: [
          { type: "prompt", text: "p" },
          { type: "base_video", url: "https://example.com/a.mp4" },
        ],
      },
    });
    expect(
      failuresOf(() => writeGenerationRequest(KLING, { ...edit, operation: "extend" })),
    ).toEqual([{ kind: "field", path: "operation" }]);
    const reference: GenerationInput = {
      type: "image",
      role: "reference",
      media: url("https://example.com/a.png"),
    };
    expect(
      failuresOf(() => writeGenerationRequest(KLING, { ...edit, inputs: [reference] })),
    ).toEqual([{ kind: "field", path: "operation" }]);
    // Kling's own base_video, as a vendor item, makes an edit too.
    const own: VendorItem = {
      type: "vendor",
      api: KLING,
      value: { type: "base_video", url: "https://example.com/b.mp4" },
    };
    expect(writeGenerationRequest(KLING, { ...edit, inputs: [own] }).path).toBe(
      "/omni-video/kling-4.0",
    );
  });

  test("the endpoint follows the inputs: none, frames only, or others", () => {
    const base: GenerationRequest = { output: "video", model: "kling-4.0", prompt: "p" };
    const first = {
      type: "image" as const,
      role: "first_frame",
      media: url("https://example.com/a.png"),
    };
    const reference = { ...first, role: "reference" };
    expect(writeGenerationRequest(KLING, base)).toEqual({
      method: "POST",
      path: "/text-to-video/kling-4.0",
      body: { prompt: "p" },
    });
    expect(writeGenerationRequest(KLING, { ...base, inputs: [first] })).toEqual({
      method: "POST",
      path: "/image-to-video/kling-4.0",
      body: {
        contents: [
          { type: "prompt", text: "p" },
          { type: "first_frame", url: "https://example.com/a.png" },
        ],
      },
    });
    expect(writeGenerationRequest(KLING, { ...base, inputs: [first, reference] }).path).toBe(
      "/omni-video/kling-4.0",
    );
    expect(writeGenerationRequest(KLING, { ...base, model: "kling 4/x" }).path).toBe(
      "/text-to-video/kling%204%2Fx",
    );
    // An omni request with nothing but its prompt is text to video.
    const prompted = withBody(F.klingOmni, { contents: [{ type: "prompt", text: "p" }] });
    expect(writeGenerationRequest(KLING, readGenerationRequest(KLING, prompted))).toEqual({
      method: "POST",
      path: "/text-to-video/kling-4.0",
      body: { prompt: "p" },
    });
    expect(
      codeOf(() => readGenerationRequest(KLING, { ...F.klingOmni, path: "/v1/videos/omni-video" })),
    ).toBe("AI_INVALID");
  });

  test("the normalizations: the prompt first, and bytes as base64 without a prefix", () => {
    const request = withBody(F.klingOmni, {
      contents: [
        { type: "refer_image", url: `data:image/png;base64,${F.PNG}`, id: "a" },
        { type: "prompt", text: "Use @a" },
      ],
      settings: { brand_new: "kept" },
    });
    expect(writeGenerationRequest(KLING, readGenerationRequest(KLING, request)).body).toEqual({
      contents: [
        { type: "prompt", text: "Use @a" },
        { type: "refer_image", url: F.PNG, id: "a" },
      ],
      settings: { brand_new: "kept" },
    });
  });

  test("fields and items that Kling adds are kept and go back, in requests and answers", () => {
    const request = withBody(F.klingOmni, {
      future: { level: 1 },
      contents: [
        { type: "prompt", text: "Sketch @s over @i" },
        { type: "sketch", url: "https://example.com/s.svg", id: "s" },
        { type: "refer_image", url: "https://example.com/i.png", id: "i", strength: 0.5 },
      ],
      settings: { resolution: "720p", brand_new: "x" },
      options: { priority: "high" },
    });
    const form = readGenerationRequest(KLING, request);
    expect(form.inputs).toEqual([
      {
        type: "vendor",
        api: KLING,
        value: { type: "sketch", url: "https://example.com/s.svg", id: "s" },
      },
      {
        type: "image",
        role: "reference",
        media: url("https://example.com/i.png"),
        extensions: { [KLING]: { id: "i", strength: 0.5 } },
      },
    ]);
    expect(form.extensions).toEqual({
      [KLING]: {
        future: { level: 1 },
        settings: { brand_new: "x" },
        options: { priority: "high" },
      },
    });
    expect(writeGenerationRequest(KLING, form)).toEqual(structuredClone(request));
    const empty = withBody(F.klingTextToVideo, { prompt: "p", contents: [] });
    expect(writeGenerationRequest(KLING, readGenerationRequest(KLING, empty))).toEqual(
      structuredClone(empty),
    );
    const answer = withData(F.klingSucceeded, {
      id: "1",
      status: "succeeded",
      queue_position: 0,
      create_time: 1,
      update_time: 2,
      outputs: [{ type: "model3d", url: "https://example.com/m.glb" }],
    });
    (answer.body as Record<string, unknown>).trace = { region: "sg" };
    const task = readGenerationTask(KLING, answer);
    expect(task.outputs).toEqual([
      { type: "vendor", api: KLING, value: { type: "model3d", url: "https://example.com/m.glb" } },
    ]);
    expect(writeGenerationTask(KLING, task)).toEqual(structuredClone(answer));
  });

  test("a poll of several ids reads as its first task, and keeps the others", () => {
    const batch = structuredClone(F.klingProcessing);
    const body = batch.body as { data: Record<string, unknown>[] };
    body.data.push({ id: "2", status: "succeeded", create_time: 3, update_time: 4, outputs: [] });
    const task = readGenerationTask(KLING, batch);
    expect(task.id).toBe("943539593730219878");
    expect(writeGenerationTask(KLING, task)).toEqual(structuredClone(batch));
  });

  test("every answer comes back as it was: the start, the polls, and an empty list", () => {
    const start = readGenerationTask(KLING, F.klingStart);
    expect(writeGenerationTask(KLING, start, { answer: "start" })).toEqual(
      structuredClone(F.klingStart),
    );
    for (const fixture of [
      F.klingSubmitted,
      F.klingProcessing,
      F.klingSucceeded,
      F.klingSound,
      F.klingFailed,
      F.klingNotFound,
    ]) {
      const task = readGenerationTask(KLING, fixture);
      expect(writeGenerationTask(KLING, task)).toEqual(structuredClone(fixture));
    }
  });

  test("the start's object and a poll's first item read as the task, times in milliseconds", () => {
    expect(readGenerationTask(KLING, F.klingStart)).toEqual({
      id: "943539593730219878",
      status: "queued",
      createdAt: 1792993723.982,
      updatedAt: 1792993723.982,
      extensions: {
        [KLING]: {
          code: 0,
          message: "SUCCEED",
          request_id: "1ceedbc3-55b4-4e3d-926f-6964422f5962",
          data: { message: "" },
        },
      },
    });
    const statuses = [
      [F.klingSubmitted, "queued"],
      [F.klingProcessing, "running"],
      [F.klingSucceeded, "succeeded"],
      [F.klingFailed, "failed"],
    ] as const;
    for (const [fixture, status] of statuses) {
      expect(readGenerationTask(KLING, fixture).status).toBe(status);
    }
    const task = readGenerationTask(KLING, F.klingSucceeded);
    expect(task.updatedAt).toBe(1792993801.151);
    expect(task.outputs).toEqual([
      {
        type: "video",
        media: url("https://example.com/generated-video.mp4"),
        duration: 10.041,
        extensions: {
          [KLING]: {
            id: "943539600010330112",
            watermark_url: "https://example.com/generated-video-watermarked.mp4",
          },
        },
      },
      {
        type: "image",
        media: url("https://example.com/cover.png"),
        extensions: {
          [KLING]: { watermark_url: "https://example.com/cover-watermarked.png", group_id: "g-1" },
        },
      },
    ]);
    expect(task.extensions?.[KLING]?.data).toEqual([
      {
        message: "",
        external_id: "i2v_v4_three_frames_1013",
        usage: { output_duration: "10" },
        billing: [{ charge_type: "unit", amount: "16", package_type: "video" }],
      },
    ]);
    expect(
      writeGenerationTask(KLING, { ...task, createdAt: 1.5, updatedAt: 2 }).body,
    ).toMatchObject({ data: [{ create_time: 1500, update_time: 2000 }] });
  });

  test("a sound is its MP3, a voice a vendor item, and a failure's message its error", () => {
    expect(readGenerationTask(KLING, F.klingSound).outputs).toEqual([
      {
        type: "audio",
        media: { type: "url", url: "https://example.com/sound.mp3", mediaType: "audio/mpeg" },
        duration: 5.04,
        extensions: {
          [KLING]: {
            id: "943539600010330999",
            wav_url: "https://example.com/sound.wav",
            wav_duration: "5.04",
          },
        },
      },
      {
        type: "vendor",
        api: KLING,
        value: {
          type: "voice",
          id: "829837252279803904",
          name: "Narrator",
          url: "https://example.com/voice.mp3",
          owned_by: "kling",
          status: "succeeded",
        },
      },
    ]);
    expect(readGenerationTask(KLING, F.klingFailed).error).toEqual({
      message: "The input triggered the content risk control of the platform.",
    });
    expect(readGenerationTask(KLING, F.klingNotFound)).toEqual({
      status: "failed",
      error: { message: "Kling has no task with the id", type: "not_found" },
      extensions: {
        [KLING]: {
          code: 0,
          message: "SUCCEED",
          request_id: "3e4f5a6b-7c8d-4e9f-a0b1-c2d3e4f5a6b7",
        },
      },
    });
  });

  test("statuses that the reader doesn't know go back, and the status and error win", () => {
    const legacy = withData(F.klingProcessing, {
      ...(F.klingProcessing.body as { data: Record<string, unknown>[] }).data[0],
      status: "succeed",
    });
    const task = readGenerationTask(KLING, legacy);
    expect(task.status).toBeUndefined();
    expect(writeGenerationTask(KLING, task)).toEqual(structuredClone(legacy));
    const won = writeGenerationTask(KLING, {
      ...task,
      status: "failed",
      error: { message: "boom" },
    }).body as { data: Record<string, unknown>[] };
    expect(won.data[0]).toMatchObject({ status: "failed", message: "boom" });
  });

  test("a writer fills the id of the request and the times that a task lacks", () => {
    const task = readGenerationTask(KLING, F.klingProcessingKeyFields);
    const before = Date.now();
    const body = writeGenerationTask(KLING, task).body as {
      request_id: string;
      data: { create_time: number; update_time: number }[];
    };
    expect(body).toMatchObject({
      code: 0,
      message: "SUCCEED",
      data: [{ id: "943539593730219878", status: "processing", message: "" }],
    });
    expect(body.request_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(body.data[0]?.create_time).toBeGreaterThanOrEqual(before);
    expect(body.data[0]?.update_time).toBeGreaterThanOrEqual(before);
  });

  test("a poll asks for one encoded id, and Kling has no cancel", () => {
    const task = readGenerationTask(KLING, F.klingStart);
    expect(pollGeneration(KLING, task)).toEqual({
      method: "GET",
      path: "/tasks?task_ids=943539593730219878",
    });
    expect(pollGeneration(KLING, { id: "a,b" })?.path).toBe("/tasks?task_ids=a%2Cb");
    expect(codeOf(() => pollGeneration(KLING, {}))).toBe("AI_INVALID");
    expect(cancelGeneration(KLING, { ...task, status: "queued" })).toBeUndefined();
  });

  // @doc docs/reference/ai.md#errors-of-the-generation-apis
  test("errors read with their codes and statuses, and go back", () => {
    expect(codeOf(() => readGenerationTask(KLING, F.klingConcurrencyError))).toBe("AI_INVALID");
    const busy = readError(KLING, F.klingConcurrencyError.body, 429);
    expect(busy).toEqual({
      message: "Concurrency or QPS exceeds the prepaid resource package limit",
      code: "1303",
      type: "rate_limit",
      status: 429,
      extensions: { [KLING]: { request_id: "4f5a6b7c-8d9e-4f0a-b1c2-d3e4f5a6b7c8" } },
    });
    expect(writeError(KLING, busy)).toEqual({ status: 429, body: F.klingConcurrencyError.body });
    const moderated = readError(KLING, F.klingContentError.body, 400);
    expect(moderated.type).toBe("content_filter");
    expect(writeError(KLING, moderated)).toEqual({ status: 400, body: F.klingContentError.body });
    const codes = [
      [1002, 401, "authentication"],
      [1102, 429, "billing"],
      [1103, 403, "permission"],
      [1201, 400, "invalid_request"],
      [1203, 404, "not_found"],
      [5001, 503, "overloaded"],
      [5002, 504, "timeout"],
    ] as const;
    for (const [code, status, type] of codes) {
      expect(readError(KLING, { code, message: "m" }, status).type).toBe(type);
    }
    const written = writeError(KLING, { message: "blocked", type: "content_filter" });
    expect(written.status).toBe(400);
    expect(written.body).toMatchObject({ code: 1301, message: "blocked" });
    expect(typeof written.body.request_id).toBe("string");
    // Another vendor's code that means something else to Kling gives way to the type.
    expect(writeError(KLING, { message: "slow", type: "rate_limit", code: "1002" })).toMatchObject({
      status: 429,
      body: { code: 1302 },
    });
    expect(writeError(KLING, { message: "new", code: "1305", status: 429 })).toMatchObject({
      status: 429,
      body: { code: 1305 },
    });
    expect(readError(KLING, "Bad Gateway", 502)).toEqual({
      message: "Bad Gateway",
      type: "server",
      status: 502,
    });
  });
});

describe("what Kling's API has no equivalent for", () => {
  const base: GenerationRequest = { output: "video", model: "kling-4.0", prompt: "p" };

  // @doc docs/reference/ai.md#generation-what-fails-without-a-fallback
  test("fields without a field fail or drop with their defaults, through the fallback", () => {
    const { seen, fallback } = recorder();
    const request: GenerationRequest = {
      ...base,
      negativePrompt: "n",
      operation: "edit",
      count: 2,
      width: 1280,
      height: 720,
      format: "video/mp4",
      background: "transparent",
      seed: 1,
      quality: "high",
      enhancePrompt: true,
      userId: "u",
    };
    expect(codeOf(() => writeGenerationRequest(KLING, request, { fallback }))).toBe("AI_UNMAPPED");
    expect(seen.map(({ path, otherwise }) => [path, otherwise])).toEqual([
      ["negativePrompt", "fail"],
      ["operation", "fail"],
      ["count", "fail"],
      ["width", "fail"],
      ["height", "fail"],
      ["format", "fail"],
      ["background", "fail"],
      ["seed", "drop"],
      ["quality", "drop"],
      ["enhancePrompt", "drop"],
      ["userId", "drop"],
    ]);
    expect(
      failuresOf(() => writeGenerationRequest(KLING, { output: "video", prompt: "p" })),
    ).toEqual([{ kind: "required", path: "model" }]);
  });

  test("inputs that Kling can't take fail, and a fallback's raw value is Kling's item", () => {
    const image = url("https://example.com/a.png");
    const sound = {
      type: "audio" as const,
      role: "reference",
      media: url("https://example.com/a.mp3"),
    };
    const inputs: NonNullable<GenerationRequest["inputs"]> = [
      { type: "image" as const, role: "mask", media: image },
      { type: "image" as const, role: "style", media: image },
      sound,
      { type: "image" as const, role: "source", media: image },
      {
        type: "image" as const,
        role: "reference",
        media: { type: "file" as const, id: "f", vendor: "kling" },
      },
      { type: "image" as const, role: "reference", media: { type: "text" as const, text: "t" } },
      { type: "vendor" as const, api: RUNWAY, value: { keyframes: [] } },
    ];
    expect(
      failuresOf(() => writeGenerationRequest(KLING, { ...base, inputs })).map((f) => f.path),
    ).toEqual(inputs.map((_, index) => `inputs[${index}]`));
    const written = writeGenerationRequest(
      KLING,
      { ...base, inputs: [sound] },
      { fallback: () => ({ raw: { type: "voice", voice_id: "829837252279803904", id: "1" } }) },
    );
    expect(written).toEqual({
      method: "POST",
      path: "/omni-video/kling-4.0",
      body: {
        contents: [
          { type: "prompt", text: "p" },
          { type: "voice", voice_id: "829837252279803904", id: "1" },
        ],
      },
    });
  });

  // @doc docs/reference/ai.md#kling
  // Kling's pages give feature_video and base_video by their URLs; images may be base64.
  test("a video of bytes fails, since Kling takes videos by URL", () => {
    const bytes = {
      type: "data" as const,
      data: new Uint8Array([0, 0, 0, 24]),
      mediaType: "video/mp4",
    };
    const inputs: GenerationInput[] = [
      { type: "video", role: "source", media: bytes },
      { type: "video", role: "reference", media: bytes },
    ];
    expect(
      failuresOf(() => writeGenerationRequest(KLING, { ...base, inputs })).map((f) => f.path),
    ).toEqual(["inputs[0]", "inputs[1]"]);
    // Runway's source given as a data URL reaches Kling as bytes.
    const runway = withBody(F.runwaySeedanceEdit, {
      model: "seedance2_5",
      promptText: "p",
      promptVideo: "data:video/mp4;base64,AAAAGA==",
    });
    expect(failuresOf(() => convertGenerationRequest(RUNWAY, KLING, runway))).toEqual([
      { kind: "item", path: "inputs[0]" },
    ]);
  });

  test("tasks: cancelled and bytes fail, an id is required, and text and progress drop", () => {
    expect(failuresOf(() => writeGenerationTask(KLING, { id: "t", status: "cancelled" }))).toEqual([
      { kind: "field", path: "status" },
    ]);
    const bytes = { type: "data" as const, data: new Uint8Array([1]), mediaType: "video/mp4" };
    expect(
      failuresOf(() =>
        writeGenerationTask(KLING, {
          status: "succeeded",
          outputs: [{ type: "video", media: bytes }],
        }),
      ),
    ).toEqual([
      { kind: "required", path: "id" },
      { kind: "item", path: "outputs[0]" },
    ]);
    const { seen, fallback } = recorder();
    const body = writeGenerationTask(
      KLING,
      {
        id: "t",
        status: "running",
        progress: 0.5,
        createdAt: 1,
        updatedAt: 1,
        outputs: [{ type: "text", text: "working" }],
      },
      { fallback },
    ).body as { data: unknown[] };
    expect(body.data).toEqual([
      { id: "t", status: "processing", create_time: 1000, update_time: 1000, outputs: [] },
    ]);
    expect(seen.map(({ path, otherwise }) => [path, otherwise])).toEqual([
      ["outputs[0]", "drop"],
      ["progress", "drop"],
    ]);
  });
});

describe("conversions from Kling's API to Runway's", () => {
  test("frames with their ids become Runway's frames, and the ids pass the fallback", () => {
    const { seen, fallback } = recorder();
    expect(convertGenerationRequest(KLING, RUNWAY, F.klingFrames, { fallback })).toEqual({
      method: "POST",
      prefix: "/v1",
      path: "/image_to_video",
      headers: HEADERS,
      body: {
        model: "kling-2.6",
        promptText: "The flower in @start opens into the bloom in @end",
        promptImage: [
          { uri: `data:image/png;base64,${F.PNG}`, position: "first" },
          { uri: "https://example.com/bloom.png", position: "last" },
        ],
        duration: 5,
        resolution: "1080p",
        audio: true,
      },
    });
    expect(seen.map(({ kind, path, otherwise }) => [kind, path, otherwise])).toEqual([
      ["extension", 'inputs[0].extensions["kling.videos"].id', "drop"],
      ["extension", 'inputs[1].extensions["kling.videos"].id', "drop"],
    ]);
  });

  test("an aspect ratio and a callback fail, until a fallback gives Runway's ratio", () => {
    expect(failuresOf(() => convertGenerationRequest(KLING, RUNWAY, F.klingTextToVideo))).toEqual([
      { kind: "field", path: "aspectRatio" },
      { kind: "field", path: "callbackUrl" },
    ]);
    const written = convertGenerationRequest(KLING, RUNWAY, F.klingTextToVideo, {
      fallback: (item) => {
        if (item.path === "aspectRatio") return { raw: { ratio: "1920:1080" } };
        return item.path === "callbackUrl" ? "drop" : undefined;
      },
    });
    expect(written).toEqual({
      method: "POST",
      prefix: "/v1",
      path: "/text_to_video",
      headers: HEADERS,
      body: {
        model: "kling-4.0",
        promptText:
          "A girl sat on the train, looking out the window with a melancholic expression, her head swaying with the train.",
        duration: 10,
        resolution: "1080p",
        ratio: "1920:1080",
      },
    });
  });

  // @doc docs/reference/ai.md#runway
  test("a base video becomes the source of Runway's video to video, in the field of the model's family", () => {
    const written = convertGenerationRequest(KLING, RUNWAY, F.klingEdit, {
      fallback: (item) => (item.path === "aspectRatio" ? "drop" : undefined),
    });
    // kling-4.0, Kling's own name, isn't kling_4 of Runway, so it is of the others' family.
    expect(written).toEqual({
      method: "POST",
      prefix: "/v1",
      path: "/video_to_video",
      headers: HEADERS,
      body: {
        model: "kling-4.0",
        promptText:
          "Edit @Video1. Remove the foreground person from the video. Keep everything else unchanged.",
        promptVideo:
          "https://p2-kling.klingai.com/kcdn/cdn-kcdn112452/kling-tob-release-note/ch12_5_guitar_foreground_source.mp4",
        resolution: "4k",
      },
    });
    // A model of the aleph family, which a caller names for Runway, takes the source as videoUri.
    const aleph = convertGenerationRequest(
      KLING,
      RUNWAY,
      { ...F.klingEdit, path: "/omni-video/aleph2" },
      { fallback: (item) => (item.path === "aspectRatio" ? "drop" : undefined) },
    );
    expect(aleph.body).toEqual({
      model: "aleph2",
      promptText:
        "Edit @Video1. Remove the foreground person from the video. Keep everything else unchanged.",
      videoUri:
        "https://p2-kling.klingai.com/kcdn/cdn-kcdn112452/kling-tob-release-note/ch12_5_guitar_foreground_source.mp4",
      resolution: "4k",
    });
    // A middle frame is Kling's own, which Runway's writer can't take.
    expect(failuresOf(() => convertGenerationRequest(KLING, RUNWAY, F.klingKeyframes))).toEqual([
      { kind: "item", path: "inputs[1]" },
    ]);
  });
});
