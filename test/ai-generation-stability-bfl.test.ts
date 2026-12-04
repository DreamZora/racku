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
    for (const fixture of [F.core, F.sd3, F.inpaint, F.styleTransfer, F.relight]) {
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
      extensions: { [S]: { mode: "text-to-image", cfg_scale: 1.5, style_preset: "cinematic" } },
    });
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
    for (const fixture of [F.flux2, F.flux3, F.flux3References, F.fill, F.ultra]) {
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

  test("FLUX 3 takes images, a tier, and its own fields, and has no seed, output_format, or webhook_url", () => {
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
    // Fields that the decision says FLUX 3 lacks stay as they came, such as those of its klein.
    const klein = readGenerationRequest(B, {
      method: "POST",
      path: "/flux-3-image-klein",
      body: { prompt: "p", seed: 1, output_format: "png", images: F.PNG },
    });
    expect(klein.seed).toBeUndefined();
    expect(klein.extensions?.[B]).toEqual({ seed: 1, output_format: "png" });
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
      ["field", "seed", "drop"],
      ["field", "format", "fail"],
      ["field", "callbackUrl", "fail"],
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

  test("references go to the fields of the model, and those it has no room for fail", () => {
    const refs = (count: number) => Array.from({ length: count }, () => image("reference", url));
    const body = (model: string, inputs: GenerationRequest["inputs"]) =>
      writeGenerationRequest(B, { output: "image", model, inputs }).body;
    expect(body("flux-3-image", refs(2))).toEqual({ images: [url.url, url.url] });
    expect(body("flux-3-image-klein", refs(1))).toEqual({ images: [url.url] });
    expect(body("flux-pro-1.0-fill", [image("reference"), image("mask", url)])).toEqual({
      image: F.PNG,
      mask: url.url,
    });
    expect(body("flux-pro-1.0-expand", refs(1))).toEqual({ image: url.url });
    expect(body("flux-pro-1.1", refs(1))).toEqual({ image_prompt: url.url });
    expect(body("flux-pro-1.1-ultra", refs(1))).toEqual({ image_prompt: url.url });
    expect(body("flux-2-max", refs(3))).toEqual({
      input_image: url.url,
      input_image_2: url.url,
      input_image_3: url.url,
    });
    expect(Object.keys(body("flux-kontext-max", refs(8)) ?? {})).toEqual([
      "input_image",
      ...[2, 3, 4, 5, 6, 7, 8].map((n) => `input_image_${n}`),
    ]);
    const unmapped = (model: string, inputs: GenerationRequest["inputs"]) =>
      unmappedOf(() => writeGenerationRequest(B, { output: "image", model, inputs }));
    expect(unmapped("flux-2-pro", refs(9))).toEqual(["inputs[8]"]);
    expect(unmapped("flux-pro-1.1", refs(2))).toEqual(["inputs[1]"]);
    expect(unmapped("flux-pro-1.0-fill", [image("mask"), image("mask")])).toEqual(["inputs[1]"]);
    expect(unmapped("flux-2-pro", [image("mask")])).toEqual(["inputs[0]"]);
    expect(unmapped("flux-pro-1.0-fill", [{ ...image("mask"), maskMode: "alpha" }])).toEqual([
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

  test("enhancePrompt is disable_pup, inverted, for flux-2-pro and flux-2-max, and prompt_upsampling otherwise", () => {
    const body = (model: string, enhancePrompt: boolean) =>
      writeGenerationRequest(B, { output: "image", model, enhancePrompt }).body;
    expect(body("flux-2-pro", true)).toEqual({ disable_pup: false });
    expect(body("flux-2-pro-preview", false)).toEqual({ disable_pup: true });
    expect(body("flux-2-max", false)).toEqual({ disable_pup: true });
    expect(body("flux-2-flex", true)).toEqual({ prompt_upsampling: true });
    expect(body("flux-kontext-pro", false)).toEqual({ prompt_upsampling: false });
    expect(body("flux-3-image", true)).toEqual({ prompt_upsampling: true });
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

  test("a poll GETs the polling_url once it is BFL's, or get_result by id", () => {
    const task = readGenerationTask(B, F.start);
    const request = pollGeneration(B, task);
    expect(request).toEqual({ method: "GET", path: F.POLLING_URL });
    expect(toRequest("https://api.bfl.ai/v1", request ?? { method: "GET", path: "/" }).url).toBe(
      F.POLLING_URL,
    );
    expect(pollGeneration(B, { id: "a b&c" })).toEqual({
      method: "GET",
      prefix: "/v1",
      path: "/get_result?id=a%20b%26c",
    });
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
    // OpenAI's masks are of alpha, which BFL's fill can't take.
    const masked = {
      ...edit,
      body: { ...edit.body, model: "flux-pro-1.0-fill", mask: { image_url: url.url } },
    };
    expect(unmappedOf(() => convertGenerationRequest("openai.images", B, masked))).toEqual([
      "inputs[1]",
      "inputs[2]",
    ]);
  });
});
