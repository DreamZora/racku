/**
 * Tests of `stability.images` and `bfl.flux`: round trips of their requests, starts, polls, and
 * results; each line of their mappings; the fields they keep; the fields that depend on the model;
 * their statuses; BFL's polling URLs; their errors; what they have no equivalent for; and a
 * conversion from OpenAI's Images API.
 *
 * @decision .agents/decisions/261128_063814-ai-generation-formats.md#tests
 * @decision .agents/decisions/261128_063814-ai-generation-formats.md#the-mappings
 * @decision .agents/decisions/261128_063814-ai-generation-formats.md#what-fails-without-a-fallback
 * @decision .agents/decisions/261128_063814-ai-generation-formats.md#http-requests-and-responses
 */
import { describe, expect, test } from "bun:test";
import {
  cancelGeneration,
  convertGenerationRequest,
  type GenerationInput,
  type GenerationRequest,
  type GenerationTask,
  pollGeneration,
  readError,
  readGenerationRequest,
  readGenerationTask,
  toRequest,
  type Unmapped,
  writeError,
  writeGenerationRequest,
  writeGenerationTask,
} from "racku/ai";
import { RackError } from "../src/errors.ts";
import * as F from "./fixtures/ai/generation/stability-bfl.ts";

const S = "stability.images";
const B = "bfl.flux";

function codeOf(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    if (error instanceof RackError) return error.code;
    throw error;
  }
  return "none";
}

/** The paths of the items that an `AI_UNMAPPED` error lists. */
function unmappedOf(run: () => unknown): string[] {
  try {
    run();
  } catch (error) {
    if (error instanceof RackError && error.code === "AI_UNMAPPED") {
      return (error.data as { items: { path: string }[] }).items.map((item) => item.path);
    }
    throw error;
  }
  return [];
}

/** The unmapped items that a write passes to its fallback, with their defaults. */
function seenBy(run: (fallback: (item: Unmapped) => undefined) => unknown): string[][] {
  const seen: string[][] = [];
  try {
    run((item) => {
      seen.push([item.kind, item.path, item.otherwise]);
      return undefined;
    });
  } catch (error) {
    if (!(error instanceof RackError) || error.code !== "AI_UNMAPPED") throw error;
  }
  return seen;
}

const png = { type: "data" as const, data: Uint8Array.fromBase64(F.PNG), mediaType: "image/png" };
const url = { type: "url" as const, url: "https://example.com/a.png" };

function image(role: string, media: GenerationInput["media"] = png): GenerationInput {
  return { type: "image", role, media };
}

// @doc docs/reference/ai.md#stability-ai
describe("Stability AI's Stable Image API", () => {
  test("requests come back as they were, multipart with accept: application/json", () => {
    for (const fixture of [
      F.core,
      F.sd3,
      F.sd3Image,
      F.ultraImage,
      F.inpaint,
      F.styleTransfer,
      F.relight,
    ]) {
      const form = readGenerationRequest(S, fixture);
      expect(writeGenerationRequest(S, form)).toEqual(structuredClone(fixture));
    }
  });

  test("the fields of a request read as the mapping says, and Stability's own stay as they came", () => {
    expect(readGenerationRequest(S, F.sd3)).toEqual({
      output: "image",
      model: "sd3.5-large-turbo",
      prompt: "Lighthouse on a cliff overlooking the ocean",
      negativePrompt: "fog",
      aspectRatio: "16:9",
      seed: 343940597,
      format: "image/jpeg",
      extensions: { [S]: { cfg_scale: 1.5, style_preset: "cinematic" } },
    });
  });

  // Stability's references of Stable Image Ultra, "The strength parameter is required when image
  // is provided.", and of Stable Diffusion 3.5, whose image-to-image "requires the prompt, image,
  // and strength parameters", with a mode that "must be set to image-to-image".
  // @decision .agents/decisions/261205_223626-ai-mappings-after-the-vendor-check.md#stability-ai
  // @doc docs/reference/ai.md#generation-what-fails-without-a-fallback
  test("an image makes ultra and sd3 requests image to image, whose strength comes from the extensions", () => {
    expect(readGenerationRequest(S, F.sd3Image)).toEqual({
      output: "image",
      model: "sd3.5-large",
      prompt: "The lighthouse at night",
      format: "image/png",
      inputs: [{ ...image("reference"), extensions: { [S]: { filename: "lighthouse.png" } } }],
      extensions: { [S]: { strength: 0.6 } },
    });
    // sd3's mode follows the inputs, so the reader keeps neither of its values.
    const text = readGenerationRequest(S, {
      method: "POST",
      path: "/stable-image/generate/sd3",
      multipart: [
        { name: "prompt", value: "p" },
        { name: "mode", value: "text-to-image" },
      ],
    });
    expect(text.extensions).toBeUndefined();
    expect(writeGenerationRequest(S, text).multipart).toEqual([{ name: "prompt", value: "p" }]);
    // Without a strength, the request fails, and a fallback may give one.
    const edit: GenerationRequest = {
      output: "image",
      model: "ultra",
      prompt: "p",
      inputs: [image("reference")],
    };
    expect(seenBy((fallback) => writeGenerationRequest(S, edit, { fallback }))).toEqual([
      ["required", "strength", "fail"],
    ]);
    const given = writeGenerationRequest(S, edit, {
      fallback: (item) => (item.kind === "required" ? { raw: { strength: 0.5 } } : undefined),
    });
    expect(given.multipart?.slice(1)).toEqual([
      { name: "prompt", value: "p" },
      { name: "strength", value: "0.5" },
    ]);
    // sd3 gets its mode, and takes no aspect ratio from an image.
    const sd3: GenerationRequest = {
      ...edit,
      model: "sd3.5-medium",
      aspectRatio: "16:9",
      extensions: { [S]: { strength: 0.5 } },
    };
    expect(seenBy((fallback) => writeGenerationRequest(S, sd3, { fallback }))).toEqual([
      ["field", "aspectRatio", "fail"],
    ]);
    const { aspectRatio: _, ...square } = sd3;
    expect(writeGenerationRequest(S, square).multipart?.slice(1)).toEqual([
      { name: "model", value: "sd3.5-medium" },
      { name: "prompt", value: "p" },
      { name: "mode", value: "image-to-image" },
      { name: "strength", value: "0.5" },
    ]);
    // Without an image, and at other endpoints, nothing changes.
    expect(
      writeGenerationRequest(S, { output: "image", model: "sd3", prompt: "p", aspectRatio: "16:9" })
        .multipart,
    ).toEqual([
      { name: "prompt", value: "p" },
      { name: "aspect_ratio", value: "16:9" },
    ]);
    const sketch = { ...edit, model: "control/sketch" };
    expect(seenBy((fallback) => writeGenerationRequest(S, sketch, { fallback }))).toEqual([]);
    // A conversion of an edit needs the strength too.
    const converted = {
      method: "POST" as const,
      path: "/images/edits",
      body: {
        model: "ultra",
        prompt: "The lighthouse in winter",
        images: [{ image_url: `data:image/png;base64,${F.PNG}` }],
      },
    };
    expect(unmappedOf(() => convertGenerationRequest("openai.images", S, converted))).toEqual([
      "strength",
    ]);
  });

  test("the model picks the endpoint, and an endpoint that isn't one fails", () => {
    expect(readGenerationRequest(S, F.core).model).toBe("core");
    expect(readGenerationRequest(S, F.inpaint).model).toBe("edit/inpaint");
    const sd3 = { ...F.sd3, multipart: F.sd3.multipart?.filter((part) => part.name !== "model") };
    expect(readGenerationRequest(S, sd3).model).toBe("sd3");
    const written = (model: string) =>
      writeGenerationRequest(S, { output: "image", model, prompt: "p" });
    expect(written("ultra").path).toBe("/stable-image/generate/ultra");
    expect(written("sd3").multipart).toEqual([{ name: "prompt", value: "p" }]);
    expect(written("sd3.5-medium")).toMatchObject({
      path: "/stable-image/generate/sd3",
      multipart: [
        { name: "model", value: "sd3.5-medium" },
        { name: "prompt", value: "p" },
      ],
    });
    expect(written("control/sketch").path).toBe("/stable-image/control/sketch");
    for (const model of ["SD3", "edit/../results", "edit//inpaint", "stable-image 2"]) {
      expect(codeOf(() => written(model))).toBe("AI_INVALID");
    }
    expect(codeOf(() => readGenerationRequest(S, { ...F.core, path: "/results/x" }))).toBe(
      "AI_INVALID",
    );
    expect(codeOf(() => readGenerationRequest(S, { ...F.core, multipart: undefined }))).toBe(
      "AI_INVALID",
    );
  });

  test("the first reference is the file image, a mask is mask of white, a style is style_image", () => {
    const inpaint = readGenerationRequest(S, F.inpaint);
    expect(inpaint.inputs).toEqual([
      {
        type: "image",
        role: "reference",
        media: png,
        extensions: { [S]: { filename: "dog-wearing-vr-goggles.png" } },
      },
      {
        type: "image",
        role: "mask",
        maskMode: "white",
        media: png,
        extensions: { [S]: { filename: "mask.png" } },
      },
    ]);
    expect(inpaint.extensions).toEqual({ [S]: { grow_mask: 5 } });
    const transfer = readGenerationRequest(S, F.styleTransfer);
    expect(transfer.inputs?.map((input) => [(input as GenerationInput).role, input])).toEqual([
      ["reference", { ...image("reference"), extensions: { [S]: { part: "init_image" } } }],
      [
        "style",
        {
          type: "image",
          role: "style",
          media: { type: "data", data: Uint8Array.fromBase64(F.JPEG), mediaType: "image/jpeg" },
          extensions: { [S]: { filename: "painting.jpg" } },
        },
      ],
    ]);
    // A second reference takes no file of its own, unless it names its part.
    const two = writeGenerationRequest(S, {
      output: "image",
      model: "edit/erase",
      inputs: [
        { ...image("reference"), extensions: { [S]: { part: "init_image" } } },
        image("reference"),
        image("mask"),
      ],
    });
    expect(two.multipart?.map((part) => part.name)).toEqual(["init_image", "image", "mask"]);
    expect(
      unmappedOf(() =>
        writeGenerationRequest(S, {
          output: "image",
          model: "edit/erase",
          inputs: [image("reference"), image("reference")],
        }),
      ),
    ).toEqual(["inputs[1]"]);
  });

  test("numbers are parsed only in the fields that hold them, and as text they write back the same", () => {
    const form = readGenerationRequest(S, {
      method: "POST",
      path: "/stable-image/edit/outpaint",
      multipart: [
        { name: "left", value: "200" },
        { name: "creativity", value: "0.50" },
        { name: "seed", value: "007" },
        { name: "prompt", value: "42" },
      ],
    });
    expect(form.prompt).toBe("42");
    expect(form.seed).toBeUndefined();
    expect(form.extensions?.[S]).toEqual({ left: 200, creativity: "0.50", seed: "007" });
    expect(writeGenerationRequest(S, form).multipart).toEqual([
      { name: "prompt", value: "42" },
      { name: "left", value: "200" },
      { name: "creativity", value: "0.50" },
      { name: "seed", value: "007" },
    ]);
  });

  test("a written request makes a request for fetch, its files a form", async () => {
    const request = toRequest(
      "https://api.stability.ai",
      writeGenerationRequest(S, readGenerationRequest(S, F.inpaint)),
    );
    expect(request.url).toBe("https://api.stability.ai/v2beta/stable-image/edit/inpaint");
    expect(request.headers.get("accept")).toBe("application/json");
    const form = await request.formData();
    expect(form.get("prompt")).toBe("dog wearing black glasses");
    expect(form.get("mask")).toBeInstanceOf(Blob);
  });

  test("answers come back as they were: results, a start, and its polls", () => {
    for (const [fixture, answer] of [
      [F.jsonAnswer, "get"],
      [F.jsonAnswer, "start"],
      [F.filteredAnswer, "get"],
      [F.asyncStart, "start"],
      [F.inProgress, "get"],
      [F.asyncResult, "get"],
    ] as const) {
      const task = readGenerationTask(S, fixture);
      expect(writeGenerationTask(S, task, { answer })).toEqual(structuredClone(fixture));
    }
  });

  test("a result reads as one image, its type from its bytes, with its seed and finish_reason", () => {
    expect(readGenerationTask(S, F.jsonAnswer)).toEqual({
      status: "succeeded",
      outputs: [
        {
          type: "image",
          media: png,
          seed: 343940597,
          extensions: { [S]: { finish_reason: "SUCCESS" } },
        },
      ],
    });
    expect(readGenerationTask(S, F.asyncStart)).toEqual({ id: F.GENERATION_ID, status: "queued" });
    expect(readGenerationTask(S, F.inProgress)).toEqual({ id: F.GENERATION_ID, status: "running" });
  });

  test("an answer of bytes reads as its JSON does, and is written as JSON", () => {
    const task = readGenerationTask(S, F.bytesAnswer);
    expect(task).toEqual({
      status: "succeeded",
      outputs: [
        {
          type: "image",
          media: { type: "data", data: Uint8Array.fromBase64(F.WEBP), mediaType: "image/webp" },
          seed: 343940597,
          extensions: { [S]: { finish_reason: "SUCCESS" } },
        },
      ],
    });
    expect(writeGenerationTask(S, task)).toEqual({
      status: 200,
      body: { image: F.WEBP, finish_reason: "SUCCESS", seed: 343940597 },
    });
    const bare = readGenerationTask(S, { status: 200, body: Uint8Array.fromBase64(F.JPEG) });
    expect(bare.outputs?.[0]).toEqual({
      type: "image",
      media: { type: "data", data: Uint8Array.fromBase64(F.JPEG), mediaType: "image/jpeg" },
    });
  });

  test("CONTENT_FILTERED fails with content_filter, its blurred image kept in outputs", () => {
    for (const fixture of [
      F.filteredAnswer,
      {
        ...F.bytesAnswer,
        headers: { "content-type": "image/webp", "finish-reason": "CONTENT_FILTERED" },
      },
    ]) {
      const task = readGenerationTask(S, fixture);
      expect(task.status).toBe("failed");
      expect(task.error).toMatchObject({ type: "content_filter", code: "CONTENT_FILTERED" });
      expect(task.outputs).toHaveLength(1);
    }
    // The task's status wins over a finish_reason that contradicts it.
    const filtered = readGenerationTask(S, F.filteredAnswer);
    const { error: _, ...cleared } = filtered;
    const reason = (task: GenerationTask) =>
      (writeGenerationTask(S, task).body as { finish_reason: string }).finish_reason;
    expect(reason({ ...cleared, status: "succeeded" })).toBe("SUCCESS");
    const success = readGenerationTask(S, F.jsonAnswer);
    expect(
      reason({ ...success, status: "failed", error: { message: "m", type: "content_filter" } }),
    ).toBe("CONTENT_FILTERED");
  });

  test("values it can't map stay as they came, and a field given twice goes back twice", () => {
    const answer = { status: 200, body: { image: 42, finish_reason: "SUCCESS", extra: [1] } };
    const task = readGenerationTask(S, answer);
    expect(task).toEqual({
      status: "succeeded",
      extensions: { [S]: { image: 42, finish_reason: "SUCCESS", extra: [1] } },
    });
    expect(writeGenerationTask(S, task)).toEqual(answer);
    const twice = {
      method: "POST" as const,
      prefix: "/v2beta",
      path: "/stable-image/generate/core",
      headers: { accept: "application/json" },
      multipart: [
        { name: "prompt", value: "a" },
        { name: "prompt", value: "b" },
      ],
    };
    const form = readGenerationRequest(S, twice);
    expect(form.prompt).toBeUndefined();
    expect(form.extensions?.[S]).toEqual({ prompt: ["a", "b"] });
    expect(writeGenerationRequest(S, form)).toEqual(twice);
    // A multipart field holds text, so an object in the extensions doesn't fit.
    const nested = { ...form, extensions: { [S]: { style: { a: 1 } } } };
    expect(codeOf(() => writeGenerationRequest(S, nested))).toBe("AI_INVALID");
  });

  test("an unknown status stays out of the task and goes back unchanged", () => {
    const fixture = { status: 202, body: { id: F.GENERATION_ID, status: "queued-for-gpu" } };
    const task = readGenerationTask(S, fixture);
    expect(task.status).toBeUndefined();
    expect(writeGenerationTask(S, task)).toEqual(fixture);
    // The task's status wins over the vendor's value in its extensions.
    expect(writeGenerationTask(S, { ...task, status: "running" }).body).toEqual({
      id: F.GENERATION_ID,
      status: "in-progress",
    });
  });

  test("a poll is GET /results/{id} for JSON, and there is no cancel", () => {
    const task = readGenerationTask(S, F.asyncStart);
    expect(pollGeneration(S, task)).toEqual({
      method: "GET",
      prefix: "/v2beta",
      path: `/results/${F.GENERATION_ID}`,
      headers: { accept: "application/json" },
    });
    expect(pollGeneration(S, { id: "a/b?c", status: "queued" })?.path).toBe("/results/a%2Fb%3Fc");
    expect(codeOf(() => pollGeneration(S, { status: "succeeded" }))).toBe("AI_INVALID");
    expect(cancelGeneration(S, task)).toBeUndefined();
  });

  test("errors read with their names, and content_moderation is content_filter with 403", () => {
    for (const fixture of [F.moderationError, F.rateLimitError, F.notFoundError, F.languageError]) {
      expect(codeOf(() => readGenerationTask(S, fixture))).toBe("AI_INVALID");
      const error = readError(S, fixture.body, fixture.status);
      expect(writeError(S, error)).toEqual(structuredClone(fixture));
    }
    expect(readError(S, F.moderationError.body, 403)).toEqual({
      message: F.moderationError.body.errors[0] ?? "",
      type: "content_filter",
      code: "content_moderation",
      status: 403,
      extensions: { [S]: { id: "ed14db44362126aab3cbd25cca51ffe3" } },
    });
    expect(readError(S, F.languageError.body, 422)).toMatchObject({
      type: "invalid_request",
      code: "invalid_language",
    });
    expect(
      writeError(S, { message: "blocked", type: "content_filter", code: "moderation_blocked" }),
    ).toEqual({
      status: 403,
      body: { id: expect.any(String), name: "content_moderation", errors: ["blocked"] },
    });
    expect(writeError(S, { message: "slow down", type: "rate_limit" })).toEqual({
      status: 429,
      body: { id: expect.any(String), name: "rate_limit_exceeded", errors: ["slow down"] },
    });
  });
});

describe("what Stability's API has no equivalent for", () => {
  const base: GenerationRequest = { output: "image", model: "core", prompt: "p" };

  test("dimensions, tiers, counts, callbacks, and the model's ratio fail; settings drop", () => {
    const seen = seenBy((fallback) =>
      writeGenerationRequest(
        S,
        {
          ...base,
          aspectRatio: "auto",
          width: 1024,
          height: 1024,
          resolution: "1k",
          count: 2,
          quality: "high",
          enhancePrompt: true,
          userId: "u",
          callbackUrl: "https://hooks.example.com",
          format: "image/gif",
        },
        { fallback },
      ),
    );
    expect(seen).toEqual([
      ["field", "aspectRatio", "fail"],
      ["field", "format", "fail"],
      ["field", "count", "fail"],
      ["field", "width", "fail"],
      ["field", "height", "fail"],
      ["field", "resolution", "fail"],
      ["field", "callbackUrl", "fail"],
      ["field", "quality", "drop"],
      ["field", "enhancePrompt", "drop"],
      ["field", "userId", "drop"],
    ]);
    expect(writeGenerationRequest(S, { ...base, count: 1, quality: "high" }).multipart).toEqual([
      { name: "prompt", value: "p" },
    ]);
  });

  test("a URL, an alpha mask, a frame, a video, and another vendor's file fail as inputs", () => {
    const request: GenerationRequest = {
      ...base,
      model: "edit/inpaint",
      inputs: [
        image("reference", url),
        { ...image("mask"), maskMode: "alpha" },
        image("first_frame"),
        { type: "video", role: "source", media: png },
        image("reference", { type: "file", id: "file-1", vendor: "openai" }),
        { type: "vendor", api: "openai.images", value: { markup: {} } },
      ],
    };
    expect(unmappedOf(() => writeGenerationRequest(S, request))).toEqual([
      "inputs[0]",
      "inputs[1]",
      "inputs[2]",
      "inputs[3]",
      "inputs[4]",
      "inputs[5]",
    ]);
    // A mask of white, or one without a mode, is Stability's mask; a second one has no file.
    for (const mask of [{ ...image("mask"), maskMode: "white" as const }, image("mask")]) {
      const written = writeGenerationRequest(S, { ...base, model: "edit/inpaint", inputs: [mask] });
      expect(written.multipart?.map((part) => part.name)).toEqual(["mask", "prompt"]);
    }
    expect(
      unmappedOf(() =>
        writeGenerationRequest(S, { ...base, inputs: [image("mask"), image("mask")] }),
      ),
    ).toEqual(["inputs[1]"]);
  });

  test("a request without a model fails as a required item, and a video as its output", () => {
    expect(
      seenBy((fallback) =>
        writeGenerationRequest(S, { output: "video", prompt: "p" }, { fallback }),
      ),
    ).toEqual([
      ["field", "output", "fail"],
      ["required", "model", "fail"],
    ]);
  });

  test("tasks that Stability can't answer with fail: failures, cancels, URLs, and a missing image", () => {
    expect(
      codeOf(() => writeGenerationTask(S, { status: "failed", error: { message: "no" } })),
    ).toBe("AI_UNMAPPED");
    expect(codeOf(() => writeGenerationTask(S, { id: "x", status: "cancelled" }))).toBe(
      "AI_UNMAPPED",
    );
    expect(codeOf(() => writeGenerationTask(S, { status: "queued" }))).toBe("AI_UNMAPPED");
    expect(
      unmappedOf(() =>
        writeGenerationTask(S, {
          status: "succeeded",
          outputs: [{ type: "image", media: url }],
        }),
      ),
    ).toEqual(["outputs[0]", "outputs"]);
    const seen = seenBy((fallback) =>
      writeGenerationTask(
        S,
        {
          id: "x",
          status: "succeeded",
          createdAt: 1,
          usage: { totalTokens: 1 },
          outputs: [
            { type: "text", text: "Here it is" },
            { type: "image", media: png, width: 1, height: 1 },
            { type: "image", media: png },
          ],
        },
        { fallback },
      ),
    );
    expect(seen).toEqual([
      ["item", "outputs[0]", "drop"],
      ["field", "outputs[1].width", "drop"],
      ["field", "outputs[1].height", "drop"],
      ["item", "outputs[2]", "fail"],
      ["field", "id", "drop"],
      ["field", "createdAt", "drop"],
      ["field", "usage", "drop"],
    ]);
  });

  test("a mask of white written for OpenAI's Images API fails, and one of alpha for Stability", () => {
    // OpenAI takes the image as a data URL; its mask marks the area to change by alpha.
    expect(unmappedOf(() => convertGenerationRequest(S, "openai.images", F.inpaint))).toEqual([
      "inputs[1]",
    ]);
    const alpha: GenerationRequest = {
      output: "image",
      model: "edit/inpaint",
      prompt: "p",
      inputs: [image("reference"), { ...image("mask"), maskMode: "alpha" }],
    };
    expect(unmappedOf(() => writeGenerationRequest(S, alpha))).toEqual(["inputs[1]"]);
    expect(
      writeGenerationRequest("openai.images", { ...alpha, model: "gpt-image-2.6-flare" }).body,
    ).toMatchObject({ mask: { image_url: `data:image/png;base64,${F.PNG}` } });
  });
});

// @doc docs/reference/ai.md#black-forest-labs
describe("Black Forest Labs' FLUX API", () => {
  test("requests come back as they were", () => {
    for (const fixture of [
      F.flux2,
      F.flux3,
      F.flux3References,
      F.flux31,
      F.fill,
      F.ultra,
      F.flux3Video,
      F.flux3Frames,
      F.flux3Extend,
      F.flux3Timed,
      F.videoEdit,
      F.videoUpscale,
    ]) {
      const form = readGenerationRequest(B, fixture);
      expect(writeGenerationRequest(B, form)).toEqual(structuredClone(fixture));
    }
  });

  test("the fields of a FLUX.2 request read as the mapping says, and BFL's own stay as they came", () => {
    expect(readGenerationRequest(B, F.flux2)).toEqual({
      output: "image",
      model: "flux-2-pro",
      prompt: "Put the armchair of image 2 in the room of image 1",
      width: 1440,
      height: 810,
      seed: 42,
      format: "image/png",
      callbackUrl: "https://hooks.example.com/bfl",
      userId: "user-42",
      enhancePrompt: false,
      inputs: [
        image("reference", { type: "url", url: "https://example.com/your-image.jpg" }),
        image("reference"),
      ],
      extensions: { [B]: { safety_tolerance: 2, webhook_secret: "whsec-1" } },
    });
  });

  test("FLUX 3 Image takes images, a tier, and its own fields, and its schema has no seed, output_format, or webhook_url", () => {
    expect(readGenerationRequest(B, F.flux3References)).toEqual({
      output: "image",
      model: "flux-3-image",
      prompt: "Turn Image 1 in the Style of Image 2",
      resolution: "2k",
      userId: "user-42",
      inputs: F.FLUX3_IMAGES.map((address) => image("reference", { type: "url", url: address })),
      extensions: { [B]: { safety_tolerance: 2, grounding: false } },
    });
    expect(readGenerationRequest(B, F.flux3).aspectRatio).toBe("21:9");
    // Normalizations: a tier reads in lowercase, and one image given as a string goes as a list.
    const one = readGenerationRequest(B, {
      method: "POST",
      path: "/flux-3-image",
      body: { prompt: "p", resolution: "1.5K", images: url.url },
    });
    expect(one).toMatchObject({ resolution: "1.5k", inputs: [image("reference", url)] });
    expect(writeGenerationRequest(B, one).body).toEqual({
      prompt: "p",
      resolution: "1.5k",
      images: [url.url],
    });
    // An image it can't read is a vendor item, which goes back in its place.
    const odd = {
      method: "POST" as const,
      prefix: "/v1",
      path: "/flux-3-image",
      body: { prompt: "p", images: [url.url, 7, F.PNG] },
    };
    const read = readGenerationRequest(B, odd);
    expect(read.inputs?.[1]).toEqual({ type: "vendor", api: B, value: { images: [7] } });
    expect(writeGenerationRequest(B, read)).toEqual(odd);
    // The schema of FLUX 3 Image [klein] has seed and output_format, which FLUX 3 Image's lacks.
    // @decision .agents/decisions/261205_223626-ai-mappings-after-the-vendor-check.md#black-forest-labs
    const klein = readGenerationRequest(B, {
      method: "POST",
      path: "/flux-3-image-klein",
      body: { prompt: "p", seed: 1, output_format: "png", images: F.PNG },
    });
    expect(klein).toMatchObject({ seed: 1, format: "image/png" });
    expect(klein.extensions).toBeUndefined();
    expect(klein.inputs).toEqual([image("reference")]);
    const seen = seenBy((fallback) =>
      writeGenerationRequest(
        B,
        {
          output: "image",
          model: "flux-3-image",
          prompt: "p",
          seed: 1,
          format: "image/png",
          callbackUrl: "https://hooks.example.com/bfl",
        },
        { fallback },
      ),
    );
    expect(seen).toEqual([
      ["field", "format", "fail"],
      ["field", "callbackUrl", "fail"],
      ["field", "seed", "drop"],
    ]);
  });

  test("a fill takes its image and a mask of white, as base64 without a prefix", () => {
    const form = readGenerationRequest(B, F.fill);
    expect(form.inputs).toEqual([image("reference"), { ...image("mask"), maskMode: "white" }]);
    expect(form).toMatchObject({ enhancePrompt: false, seed: 7, format: "image/jpeg" });
    expect(form.extensions?.[B]).toEqual({ steps: 50, guidance: 60, safety_tolerance: 2 });
    const ultra = readGenerationRequest(B, F.ultra);
    expect(ultra.inputs).toEqual([
      image("reference", {
        type: "data",
        data: Uint8Array.fromBase64(F.JPEG),
        mediaType: "image/jpeg",
      }),
    ]);
    // A data URL goes as base64 without its prefix.
    const written = writeGenerationRequest(B, {
      output: "image",
      model: "flux-kontext-pro",
      inputs: [image("reference", png)],
    });
    expect(written.body).toEqual({ input_image: F.PNG });
  });

  // The inputs of each endpoint's schema in BFL's openapi.json.
  // @decision .agents/decisions/261205_223626-ai-mappings-after-the-vendor-check.md#black-forest-labs
  test("references go to the fields of the endpoint, and those it has no room for fail", () => {
    const refs = (count: number) => Array.from({ length: count }, () => image("reference", url));
    const mask = image("mask", url);
    const body = (model: string, inputs: GenerationRequest["inputs"]) =>
      writeGenerationRequest(B, { output: "image", model, inputs }).body;
    expect(body("flux-3-image", refs(2))).toEqual({ images: [url.url, url.url] });
    expect(body("flux-3-image-klein", refs(1))).toEqual({ images: [url.url] });
    expect(body("flux-3.1-image", refs(10))).toEqual({ images: refs(10).map(() => url.url) });
    expect(body("flux-3.1-image", [...refs(9), mask])).toEqual({
      images: refs(9).map(() => url.url),
      mask: url.url,
    });
    expect(body("flux-pro-1.0-fill", [image("reference"), mask])).toEqual({
      image: F.PNG,
      mask: url.url,
    });
    expect(body("flux-tools/erase-v1", [image("reference"), mask])).toEqual({
      image: F.PNG,
      mask: url.url,
    });
    expect(body("flux-tools/deblur-v1", refs(1))).toEqual({ image: url.url });
    expect(body("flux-pro-1.0-expand", refs(1))).toEqual({ image: url.url });
    expect(body("flux-tools/outpainting-v1", refs(1))).toEqual({ input_image: url.url });
    for (const model of ["flux-dev", "flux-pro-1.1", "flux-pro-1.1-ultra"]) {
      expect(body(model, refs(1))).toEqual({ image_prompt: url.url });
    }
    expect(body("flux-2-max", refs(3))).toEqual({
      input_image: url.url,
      input_image_2: url.url,
      input_image_3: url.url,
    });
    expect(Object.keys(body("flux-2-flex", refs(8)) ?? {})).toEqual([
      "input_image",
      ...[2, 3, 4, 5, 6, 7, 8].map((n) => `input_image_${n}`),
    ]);
    for (const model of ["flux-kontext-max", "flux-2-klein-4b", "flux-2-klein-9b-preview"]) {
      expect(Object.keys(body(model, refs(4)) ?? {})).toEqual([
        "input_image",
        ...[2, 3, 4].map((n) => `input_image_${n}`),
      ]);
    }
    const unmapped = (model: string, inputs: GenerationRequest["inputs"]) =>
      unmappedOf(() => writeGenerationRequest(B, { output: "image", model, inputs }));
    expect(unmapped("flux-2-pro", refs(9))).toEqual(["inputs[8]"]);
    expect(unmapped("flux-kontext-pro", refs(5))).toEqual(["inputs[4]"]);
    expect(unmapped("flux-2-klein-9b", refs(5))).toEqual(["inputs[4]"]);
    expect(unmapped("flux-3-image", refs(11))).toEqual(["inputs[10]"]);
    expect(unmapped("flux-3.1-image", [...refs(10), mask])).toEqual(["inputs[9]"]);
    expect(unmapped("flux-pro-1.1", refs(2))).toEqual(["inputs[1]"]);
    expect(unmapped("flux-tools/outpainting-v1", refs(2))).toEqual(["inputs[1]"]);
    expect(unmapped("flux-pro-1.0-fill", [image("mask"), image("mask")])).toEqual(["inputs[1]"]);
    expect(unmapped("flux-2-pro", [image("mask")])).toEqual(["inputs[0]"]);
    // Expand and deblur take no mask, and FLUX 3 Image none either.
    for (const model of ["flux-pro-1.0-expand", "flux-tools/deblur-v1", "flux-3-image"]) {
      expect(unmapped(model, [image("reference"), mask])).toEqual(["inputs[1]"]);
    }
    expect(unmapped("flux-pro-1.0-fill", [{ ...image("mask"), maskMode: "alpha" }])).toEqual([
      "inputs[0]",
    ]);
    expect(unmapped("flux-3.1-image", [{ ...image("mask"), maskMode: "alpha" }])).toEqual([
      "inputs[0]",
    ]);
    expect(
      unmapped("flux-2-pro", [
        image("reference", { type: "file", id: "f", vendor: "openai" }),
        image("style"),
        { type: "video", role: "reference", media: url },
      ]),
    ).toEqual(["inputs[0]", "inputs[1]", "inputs[2]"]);
  });

  test("numbered images map up to the first one missing, and the others stay as they came", () => {
    const fixture = {
      method: "POST" as const,
      prefix: "/v1",
      path: "/flux-2-flex",
      body: { prompt: "p", input_image: url.url, input_image_3: F.PNG, width: 0, height: 0 },
    };
    const form = readGenerationRequest(B, fixture);
    expect(form.inputs).toEqual([image("reference", url)]);
    expect(form.extensions?.[B]).toEqual({ input_image_3: F.PNG, width: 0, height: 0 });
    expect(writeGenerationRequest(B, form)).toEqual(fixture);
  });

  // @decision .agents/decisions/261205_223626-ai-mappings-after-the-vendor-check.md#black-forest-labs
  test("enhancePrompt is disable_pup, inverted, or prompt_upsampling, by the endpoint's schema, and drops without either", () => {
    const body = (model: string, enhancePrompt: boolean) =>
      writeGenerationRequest(B, { output: "image", model, enhancePrompt }).body;
    expect(body("flux-2-pro", true)).toEqual({ disable_pup: false });
    expect(body("flux-2-pro-preview", false)).toEqual({ disable_pup: true });
    expect(body("flux-2-max", false)).toEqual({ disable_pup: true });
    expect(body("flux-tools/outpainting-v1", true)).toEqual({ disable_pup: false });
    expect(body("flux-2-flex", true)).toEqual({ prompt_upsampling: true });
    expect(body("flux-kontext-pro", false)).toEqual({ prompt_upsampling: false });
    expect(body("flux-pro-1.0-fill", true)).toEqual({ prompt_upsampling: true });
    for (const model of ["flux-3-image", "flux-3.1-image", "flux-2-klein-4b"]) {
      expect(
        seenBy((fallback) =>
          writeGenerationRequest(B, { output: "image", model, enhancePrompt: true }, { fallback }),
        ),
      ).toEqual([["field", "enhancePrompt", "drop"]]);
      expect(body(model, true)).toEqual({});
    }
    // The field that the model doesn't map stays as it came.
    const flex = readGenerationRequest(B, {
      method: "POST",
      path: "/flux-2-flex",
      body: { prompt: "p", disable_pup: true },
    });
    expect(flex.enhancePrompt).toBeUndefined();
    expect(flex.extensions?.[B]).toEqual({ disable_pup: true });
  });

  test("the model is the path, encoded segment by segment, and a path that leaves the API fails", () => {
    const request = readGenerationRequest(B, {
      method: "POST",
      path: "/flux-tools/erase-v1",
      body: { image: F.PNG, mask: F.PNG },
    });
    expect(request.model).toBe("flux-tools/erase-v1");
    expect(writeGenerationRequest(B, request).path).toBe("/flux-tools/erase-v1");
    const write = (model: string) => writeGenerationRequest(B, { output: "image", model });
    expect(write("flux pro?x").path).toBe("/flux%20pro%3Fx");
    for (const model of ["../credits", "flux-tools//x", "."]) {
      expect(codeOf(() => write(model))).toBe("AI_INVALID");
    }
    expect(
      codeOf(() => readGenerationRequest(B, { method: "GET", path: "/get_result?id=1" })),
    ).toBe("AI_INVALID");
    expect(
      seenBy((fallback) => writeGenerationRequest(B, { output: "image" }, { fallback })),
    ).toEqual([["required", "model", "fail"]]);
  });

  test("starts and polls come back as they were", () => {
    for (const [fixture, answer] of [
      [F.start, "start"],
      [F.webhookStart, "start"],
      [F.pending, "get"],
      [F.reasoning, "get"],
      [F.generating, "get"],
      [F.ready, "get"],
      [F.requestModerated, "get"],
      [F.contentModerated, "get"],
      [F.error, "get"],
      [F.failed, "get"],
      [F.noCard, "get"],
      [F.notFound, "get"],
      [F.unknownStatus, "get"],
    ] as const) {
      const task = readGenerationTask(B, fixture);
      expect(writeGenerationTask(B, task, { answer })).toEqual(structuredClone(fixture));
    }
  });

  test("every status reads as the table says, and one it doesn't know stays out", () => {
    const read = (fixture: { status: number; body: unknown }) => readGenerationTask(B, fixture);
    expect(read(F.start)).toEqual({
      id: F.TASK_ID,
      status: "queued",
      extensions: { [B]: { polling_url: F.POLLING_URL, cost: 3, input_mp: 0, output_mp: 1.17 } },
    });
    for (const [fixture, status, type] of [
      [F.pending, "queued", undefined],
      [F.reasoning, "running", undefined],
      [F.generating, "running", undefined],
      [F.ready, "succeeded", undefined],
      [F.requestModerated, "failed", "content_filter"],
      [F.contentModerated, "failed", "content_filter"],
      [F.error, "failed", undefined],
      [F.failed, "failed", undefined],
      [F.noCard, "failed", undefined],
      [F.notFound, "failed", "not_found"],
      [F.unknownStatus, undefined, undefined],
    ] as const) {
      const task = read(fixture);
      expect([task.status, task.error?.type]).toEqual([status, type]);
    }
    expect(read(F.generating).progress).toBe(0.6);
    expect(read(F.requestModerated).error).toEqual({
      message: "Request Moderated: Violence, Sexual Content, Self Harm",
      type: "content_filter",
      code: "Request Moderated",
    });
    expect(read(F.unknownStatus).extensions).toEqual({ [B]: { status: "Upscaling" } });
    expect(read(F.ready).outputs).toEqual([
      {
        type: "image",
        media: { type: "url", url: (F.ready.body as { result: { sample: string } }).result.sample },
      },
    ]);
    // A progress beyond 0 to 1 stays as it came.
    const percent = { status: 200, body: { id: F.TASK_ID, status: "Generating", progress: 45 } };
    expect(read(percent).progress).toBeUndefined();
    expect(read(percent).extensions).toEqual({ [B]: { progress: 45 } });
  });

  test("the vendor's own status goes back while it reads as the task's, and the task's wins", () => {
    const task = readGenerationTask(B, F.reasoning);
    expect(task.extensions).toEqual({ [B]: { status: "Reasoning" } });
    const status = (from: GenerationTask) =>
      (writeGenerationTask(B, from).body as { status: string }).status;
    expect(status(task)).toBe("Reasoning");
    expect(status({ ...task, status: "succeeded" })).toBe("Ready");
    expect(status({ id: "x", status: "running" })).toBe("Generating");
    expect(
      status({ id: "x", status: "failed", error: { message: "m", type: "content_filter" } }),
    ).toBe("Content Moderated");
    expect(status({ id: "x", status: "failed", error: { message: "m", type: "not_found" } })).toBe(
      "Task not found",
    );
    expect(status({ id: "x", status: "failed", error: { message: "m" } })).toBe("Error");
  });

  // BFL's integration guidelines: "you must use the polling_url returned in the initial request
  // response", and its page of FLUX 3.1 Image: a start with webhook_url "returns status:
  // "processing" without a polling_url".
  // @decision .agents/decisions/261205_223626-ai-mappings-after-the-vendor-check.md#black-forest-labs
  test("a poll GETs the polling_url once it is BFL's, and a task without one has no poll", () => {
    const task = readGenerationTask(B, F.start);
    const request = pollGeneration(B, task);
    expect(request).toEqual({ method: "GET", path: F.POLLING_URL });
    expect(toRequest("https://api.bfl.ai/v1", request ?? { method: "GET", path: "/" }).url).toBe(
      F.POLLING_URL,
    );
    const hooked = readGenerationTask(B, F.webhookStart);
    expect(hooked).toEqual({
      id: F.TASK_ID,
      status: "running",
      extensions: {
        [B]: { status: "processing", webhook_url: "https://hooks.example.com/bfl", cost: 3 },
      },
    });
    for (const unpolled of [hooked, { id: "a b&c" }]) {
      let error: unknown;
      try {
        pollGeneration(B, unpolled);
      } catch (thrown) {
        error = thrown;
      }
      expect(error).toBeInstanceOf(RackError);
      expect((error as RackError).code).toBe("AI_UNMAPPED");
      expect((error as RackError).data).toEqual({
        api: B,
        items: [
          { api: B, kind: "field", path: "polling_url", value: undefined, otherwise: "fail" },
        ],
      });
    }
    for (const polling_url of [
      "https://evil.example/v1/get_result?id=1",
      "https://bfl.ai.evil.example/v1/get_result?id=1",
      "http://api.eu2.bfl.ai/v1/get_result?id=1",
      "https://user:pass@api.bfl.ai/v1/get_result?id=1",
      "/v1/get_result?id=1",
      42,
    ]) {
      const foreign: GenerationTask = { id: F.TASK_ID, extensions: { [B]: { polling_url } } };
      expect(codeOf(() => pollGeneration(B, foreign))).toBe("AI_INVALID");
    }
    expect(
      codeOf(() => pollGeneration(B, { extensions: { [B]: { polling_url: F.POLLING_URL } } })),
    ).toBe("AI_INVALID");
    expect(cancelGeneration(B, task)).toBeUndefined();
  });

  test("errors read their detail, text or FastAPI's list, and write back", () => {
    for (const fixture of [F.validationError, F.creditsError]) {
      expect(codeOf(() => readGenerationTask(B, fixture))).toBe("AI_INVALID");
      const error = readError(B, fixture.body, fixture.status);
      expect(writeError(B, error)).toEqual(structuredClone(fixture));
    }
    expect(readError(B, F.validationError.body, 422)).toEqual({
      message: "Input should be a multiple of 16",
      type: "invalid_request",
      code: "multiple_of",
      param: "width",
      status: 422,
      extensions: { [B]: { detail: F.validationError.body.detail } },
    });
    expect(readError(B, F.creditsError.body, 402)).toEqual({
      message: "Insufficient credits",
      type: "billing",
      status: 402,
    });
    // BFL has no moderation error, so content_filter is its error of an invalid request.
    expect(writeError(B, { message: "blocked", type: "content_filter" })).toEqual({
      status: 400,
      body: { detail: "blocked" },
    });
  });

  // The fields of each endpoint's schema in BFL's openapi.json.
  // @decision .agents/decisions/261205_223626-ai-mappings-after-the-vendor-check.md#black-forest-labs
  // @doc docs/reference/ai.md#generation-what-fails-without-a-fallback
  test("each endpoint takes the fields of its schema, and a field that the schema lacks fails or drops", () => {
    const seen = (request: GenerationRequest) =>
      seenBy((fallback) => writeGenerationRequest(B, request, { fallback }));
    const full: GenerationRequest = {
      output: "image",
      prompt: "p",
      width: 1024,
      height: 768,
      aspectRatio: "16:9",
      resolution: "2k",
      seed: 3,
      format: "image/png",
      userId: "u",
      callbackUrl: "https://hooks.example.com/bfl",
    };
    // FLUX1.1 [pro] Ultra takes an aspect ratio, and no dimensions.
    expect(seen({ ...full, model: "flux-pro-1.1-ultra" })).toEqual([
      ["field", "width", "fail"],
      ["field", "height", "fail"],
      ["field", "resolution", "fail"],
    ]);
    // FLUX.2 takes dimensions, and no aspect ratio or tier.
    expect(seen({ ...full, model: "flux-2-pro" })).toEqual([
      ["field", "aspectRatio", "fail"],
      ["field", "resolution", "fail"],
    ]);
    // Erase takes no prompt.
    expect(seen({ ...full, model: "flux-tools/erase-v1" })).toEqual([
      ["field", "prompt", "fail"],
      ["field", "width", "fail"],
      ["field", "height", "fail"],
      ["field", "aspectRatio", "fail"],
      ["field", "resolution", "fail"],
    ]);
    // FLUX 3.1 Image has no seed, and FLUX 3 Image [klein] no webhook_url.
    expect(seen({ ...full, model: "flux-3.1-image" })).toEqual([["field", "seed", "drop"]]);
    expect(seen({ ...full, model: "flux-3-image-klein" })).toEqual([
      ["field", "callbackUrl", "fail"],
    ]);
    expect(writeGenerationRequest(B, { ...full, model: "flux-3.1-image" }).body).toEqual({
      prompt: "p",
      width: 1024,
      height: 768,
      aspect_ratio: "16:9",
      resolution: "2k",
      output_format: "png",
      user: "u",
      webhook_url: "https://hooks.example.com/bfl",
    });
    // Their formats are JPEG and PNG, where the older endpoints take WebP too.
    expect(seen({ output: "image", model: "flux-3.1-image", format: "image/webp" })).toEqual([
      ["field", "format", "fail"],
    ]);
    expect(
      writeGenerationRequest(B, { output: "image", model: "flux-2-pro", format: "image/webp" })
        .body,
    ).toEqual({ output_format: "webp" });
    // A field that an endpoint's schema lacks stays as it came when read.
    const ultra = readGenerationRequest(B, {
      method: "POST",
      path: "/flux-pro-1.1-ultra",
      body: { prompt: "p", width: 1024, height: 768 },
    });
    expect(ultra.width).toBeUndefined();
    expect(ultra.extensions?.[B]).toEqual({ width: 1024, height: 768 });
  });

  // @doc docs/reference/ai.md#generation-normalizations
  // @decision .agents/decisions/261205_223626-ai-mappings-after-the-vendor-check.md#black-forest-labs
  test("a tier is written in the case of the endpoint's values, and in lowercase where it lists none", () => {
    const tier = (model: string, resolution: string) =>
      writeGenerationRequest(B, {
        output: model === "flux-3-video" ? "video" : "image",
        model,
        resolution,
      }).body;
    expect(readGenerationRequest(B, F.flux31).resolution).toBe("4mp");
    expect(tier("flux-3.1-image", "4mp")).toEqual({ resolution: "4MP" });
    expect(tier("flux-3.1-image", "2K")).toEqual({ resolution: "2k" });
    expect(tier("flux-3.1-image", "match_first_image")).toEqual({
      resolution: "match_first_image",
    });
    expect(tier("flux-3-image", "1.5K")).toEqual({ resolution: "1.5k" });
    expect(tier("flux-3-video", "UHD")).toEqual({ mode: "t2v", resolution: "uhd" });
    // A tier that the endpoint doesn't list goes as before, for BFL to answer.
    expect(tier("flux-3.1-image", "32MP")).toEqual({ resolution: "32mp" });
  });

  // BFL's openapi.json: flux-3-video's modes t2v, i2v with keyframes, and v2v with start_video,
  // and the video tools' video and input_video.
  // @decision .agents/decisions/261205_223626-ai-mappings-after-the-vendor-check.md#black-forest-labs
  // @doc docs/reference/ai.md#generation-normalizations
  test("the video endpoints answer with a video, and flux-3-video's mode follows its inputs", () => {
    expect(readGenerationRequest(B, F.flux3Video)).toEqual({
      output: "video",
      model: "flux-3-video",
      prompt: "A lighthouse at dawn, waves breaking below",
      duration: 8,
      aspectRatio: "16:9",
      resolution: "fhd",
      audio: false,
      userId: "user-42",
      extensions: { [B]: { safety_tolerance: 2 } },
    });
    const drive = { type: "url" as const, url: "https://example.com/drive.mp4" };
    const video: GenerationInput = { type: "video", role: "source", media: drive };
    expect(readGenerationRequest(B, F.flux3Frames).inputs).toEqual([
      image("first_frame", { type: "url", url: "https://example.com/closed.png" }),
      image("last_frame", { type: "url", url: "https://example.com/open.png" }),
    ]);
    expect(readGenerationRequest(B, F.flux3Extend)).toMatchObject({
      operation: "extend",
      inputs: [video],
    });
    // Keyframes at the seconds that a request sets stay as they came, with the mode.
    const timed = readGenerationRequest(B, F.flux3Timed);
    expect(timed.inputs).toBeUndefined();
    expect(timed.extensions?.[B]).toEqual({
      mode: "i2v",
      keyframes: (F.flux3Timed.body as Record<string, unknown>).keyframes,
      duration: "auto",
    });
    const request = (fields: Partial<GenerationRequest>): GenerationRequest => ({
      output: "video",
      model: "flux-3-video",
      ...fields,
    });
    const write = (fields: Partial<GenerationRequest>) =>
      writeGenerationRequest(B, request(fields)).body;
    expect(write({ prompt: "p", inputs: [image("first_frame", url)] })).toEqual({
      mode: "i2v",
      prompt: "p",
      keyframes: url.url,
    });
    expect(write({ inputs: [image("last_frame", url), image("first_frame", png)] })).toEqual({
      mode: "i2v",
      keyframes: [F.PNG, url.url],
    });
    expect(write({ inputs: [video], operation: "extend" })).toEqual({
      mode: "v2v",
      start_video: drive.url,
    });
    expect(write({ inputs: [video] })).toEqual({ mode: "v2v", start_video: drive.url });
    expect(write({ prompt: "p" })).toEqual({ mode: "t2v", prompt: "p" });
    // A last frame needs a first, a source can't join frames, and an edit isn't an extension.
    const seen = (fields: Partial<GenerationRequest>) =>
      seenBy((fallback) => writeGenerationRequest(B, request(fields), { fallback }));
    expect(seen({ inputs: [image("last_frame", url)] })).toEqual([["item", "inputs[0]", "fail"]]);
    expect(seen({ inputs: [image("first_frame", url), video] })).toEqual([
      ["item", "inputs[1]", "fail"],
    ]);
    expect(seen({ inputs: [image("reference", url)] })).toEqual([["item", "inputs[0]", "fail"]]);
    expect(seen({ inputs: [video], operation: "edit" })).toEqual([["field", "operation", "fail"]]);
    expect(seen({ operation: "extend" })).toEqual([["field", "operation", "fail"]]);
    expect(
      seen({ callbackUrl: "https://hooks.example.com/bfl", seed: 1, width: 1280, height: 720 }),
    ).toEqual([
      ["field", "width", "fail"],
      ["field", "height", "fail"],
      ["field", "callbackUrl", "fail"],
      ["field", "seed", "drop"],
    ]);
    // The video tools take their source, and video-edit-v1 edits it.
    expect(readGenerationRequest(B, F.videoEdit)).toEqual({
      output: "video",
      model: "flux-tools/video-edit-v1",
      prompt: "Make it snow",
      operation: "edit",
      inputs: [{ ...video, media: { type: "url", url: "https://example.com/street.mp4" } }],
      extensions: { [B]: { safety_tolerance: 2 } },
    });
    const edit = request({ model: "flux-tools/video-edit-v1", inputs: [video] });
    expect(seenBy((fallback) => writeGenerationRequest(B, edit, { fallback }))).toEqual([]);
    expect(
      seenBy((fallback) =>
        writeGenerationRequest(B, { ...edit, operation: "extend" }, { fallback }),
      ),
    ).toEqual([["field", "operation", "fail"]]);
    expect(readGenerationRequest(B, F.videoUpscale)).toEqual({
      output: "video",
      model: "flux-tools/video-upscale-v1",
      callbackUrl: "https://hooks.example.com/bfl",
      inputs: [{ ...video, media: { type: "url", url: "https://example.com/clip.mp4" } }],
      extensions: { [B]: { upscale_factor: 2, creativity: 0 } },
    });
    // Base64 of a video is an MP4's, as BFL takes it.
    const bytes = readGenerationRequest(B, {
      method: "POST",
      path: "/flux-tools/video-upscale-v1",
      body: { input_video: F.PNG },
    });
    expect(bytes.inputs).toMatchObject([
      { type: "video", role: "source", media: { type: "data", mediaType: "video/mp4" } },
    ]);
    // An image endpoint generates no video, and a video endpoint no image.
    for (const [output, model] of [
      ["video", "flux-2-pro"],
      ["image", "flux-3-video"],
    ] as const) {
      expect(
        seenBy((fallback) => writeGenerationRequest(B, { output, model }, { fallback })),
      ).toEqual([["field", "output", "fail"]]);
    }
  });

  // BFL's FLUX 3 guide gives the samples of its video endpoints as MP4 URLs.
  // @decision .agents/decisions/261205_223626-ai-mappings-after-the-vendor-check.md#black-forest-labs
  test("a sample whose URL's path ends with .mp4 or .mov reads as a video, which is written as the sample", () => {
    const task = readGenerationTask(B, F.readyVideo);
    const sample = (F.readyVideo.body as { result: { sample: string } }).result.sample;
    expect(task.outputs).toEqual([{ type: "video", media: { type: "url", url: sample } }]);
    expect(writeGenerationTask(B, task)).toEqual(structuredClone(F.readyVideo));
    const typeOf = (address: string) =>
      readGenerationTask(B, {
        status: 200,
        body: { id: "t", status: "Ready", result: { sample: address } },
      }).outputs?.[0]?.type;
    expect(typeOf("https://delivery.bfl.ai/t/clip.MOV")).toBe("video");
    expect(typeOf("https://delivery.bfl.ai/t/sample.png?name=x.mp4")).toBe("image");
    expect(typeOf("https://delivery.bfl.ai/t/sample.jpeg")).toBe("image");
  });

  // BFL's FLUX 3 guide: "A failed task can come back as HTTP 503 with a normal JSON body. Read
  // status from the body before treating a 503 as a retryable outage."
  // @doc docs/reference/ai.md#errors-of-the-generation-apis
  // @decision .agents/decisions/261205_223626-ai-mappings-after-the-vendor-check.md#black-forest-labs
  test("a 503 whose body is a task reads as that task, and other answers of 400 or above as errors", () => {
    expect(readGenerationTask(B, F.failedWith503)).toEqual({
      id: F.TASK_ID,
      status: "failed",
      error: { message: "Error", code: "Error" },
    });
    for (const answer of [
      { status: 503, body: { detail: "Service Unavailable" } },
      { status: 503, body: { id: F.TASK_ID, status: "Upscaling" } },
      { status: 503, body: { status: "Error" } },
      { status: 503, body: "Service Unavailable" },
      { status: 500, body: F.failedWith503.body },
    ]) {
      expect(codeOf(() => readGenerationTask(B, answer))).toBe("AI_INVALID");
    }
  });

  // @decision .agents/decisions/261205_223626-ai-mappings-after-the-vendor-check.md#what-changes
  test("an endpoint that the table lacks is written as before, by the start of its name", () => {
    const body = (model: string, fields: Partial<GenerationRequest>) =>
      writeGenerationRequest(B, { output: "image", model, ...fields }).body;
    expect(
      body("flux-3-next", {
        inputs: [image("reference", url)],
        resolution: "2K",
        enhancePrompt: true,
      }),
    ).toEqual({ images: [url.url], resolution: "2k", prompt_upsampling: true });
    expect(
      body("flux-2-pro-next", { enhancePrompt: true, inputs: [image("reference", url)] }),
    ).toEqual({ disable_pup: false, input_image: url.url });
    expect(body("flux-tools/vto-v2", { seed: 3, aspectRatio: "1:1" })).toEqual({
      seed: 3,
      aspect_ratio: "1:1",
    });
    expect(
      body("flux-pro-1.0-fill-finetuned", {
        inputs: [image("reference", url), image("mask", url)],
      }),
    ).toEqual({ image: url.url, mask: url.url });
  });
});

describe("what BFL's API has no equivalent for", () => {
  const base: GenerationRequest = { output: "image", model: "flux-2-pro", prompt: "p" };

  test("a negative prompt, counts, durations, and audio fail; quality drops", () => {
    const seen = seenBy((fallback) =>
      writeGenerationRequest(
        B,
        { ...base, negativePrompt: "n", count: 2, duration: 5, audio: true, quality: "high" },
        { fallback },
      ),
    );
    expect(seen).toEqual([
      ["field", "negativePrompt", "fail"],
      ["field", "count", "fail"],
      ["field", "duration", "fail"],
      ["field", "audio", "fail"],
      ["field", "quality", "drop"],
    ]);
  });

  test("a start answers with the polling_url, which only the vendor or a fallback knows", () => {
    const task: GenerationTask = { id: "t", status: "queued" };
    expect(unmappedOf(() => writeGenerationTask(B, task, { answer: "start" }))).toEqual([
      `extensions["${B}"].polling_url`,
    ]);
    const written = writeGenerationTask(B, task, {
      answer: "start",
      fallback: (item) =>
        item.kind === "required"
          ? { raw: { polling_url: "https://gateway.example/poll/t" } }
          : undefined,
    });
    expect(written.body).toEqual({ id: "t", polling_url: "https://gateway.example/poll/t" });
    expect(
      codeOf(() => writeGenerationTask(B, { ...task, status: "succeeded" }, { answer: "start" })),
    ).toBe("AI_UNMAPPED");
  });

  test("a cancelled task, a task without an id, and outputs BFL can't hold fail", () => {
    expect(codeOf(() => writeGenerationTask(B, { id: "t", status: "cancelled" }))).toBe(
      "AI_UNMAPPED",
    );
    expect(codeOf(() => writeGenerationTask(B, { status: "queued" }))).toBe("AI_UNMAPPED");
    expect(
      unmappedOf(() =>
        writeGenerationTask(B, {
          id: "t",
          status: "succeeded",
          outputs: [
            { type: "image", media: png },
            { type: "image", media: url },
            { type: "image", media: url },
          ],
        }),
      ),
    ).toEqual(["outputs[0]", "outputs[2]"]);
    const seen = seenBy((fallback) =>
      writeGenerationTask(
        B,
        {
          id: "t",
          model: "flux-2-pro",
          status: "succeeded",
          createdAt: 1,
          outputs: [
            { type: "text", text: "t" },
            { type: "image", media: url, seed: 3, revisedPrompt: "r" },
          ],
        },
        { fallback },
      ),
    );
    expect(seen).toEqual([
      ["item", "outputs[0]", "drop"],
      ["field", "outputs[1].seed", "drop"],
      ["field", "outputs[1].revisedPrompt", "drop"],
      ["field", "model", "drop"],
      ["field", "createdAt", "drop"],
    ]);
  });
});

describe("a conversion from OpenAI's Images API to BFL's", () => {
  test("an edit's references become FLUX.2's input images, with the common fields", () => {
    const edit = {
      method: "POST" as const,
      path: "/images/edits",
      body: {
        model: "flux-2-pro",
        prompt: "Put the otter in a teacup",
        n: 1,
        size: "1024x1536",
        output_format: "png",
        quality: "high",
        safety_identifier: "user-42",
        images: [
          { image_url: "https://example.com/otter.png" },
          { image_url: `data:image/png;base64,${F.PNG}` },
        ],
      },
    };
    const seen: string[] = [];
    const written = convertGenerationRequest("openai.images", B, edit, {
      fallback: (item) => {
        seen.push(item.path);
        return undefined;
      },
    });
    expect(written).toEqual({
      method: "POST",
      prefix: "/v1",
      path: "/flux-2-pro",
      body: {
        prompt: "Put the otter in a teacup",
        width: 1024,
        height: 1536,
        output_format: "png",
        user: "user-42",
        input_image: "https://example.com/otter.png",
        input_image_2: F.PNG,
      },
    });
    expect(seen).toEqual(["quality"]);
    // OpenAI's masks are of alpha, which BFL's fill can't take, and the fill's schema has no
    // dimensions.
    const masked = {
      ...edit,
      body: { ...edit.body, model: "flux-pro-1.0-fill", mask: { image_url: url.url } },
    };
    expect(unmappedOf(() => convertGenerationRequest("openai.images", B, masked))).toEqual([
      "inputs[1]",
      "inputs[2]",
      "width",
      "height",
    ]);
  });
});
