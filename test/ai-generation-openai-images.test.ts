/**
 * Tests of `openai.images`, the reference module of the generation form: round trips of
 * generations, edits, and answers; multipart edits; fields and inputs without an equivalent;
 * tasks it can't express; and its errors.
 *
 * @decision .agents/decisions/261128_063814-ai-generation-formats.md#tests
 * @decision .agents/decisions/261128_063814-ai-generation-formats.md#the-mappings
 * @decision .agents/decisions/261128_063814-ai-generation-formats.md#what-fails-without-a-fallback
 * @decision .agents/decisions/261205_223626-ai-mappings-after-the-vendor-check.md#openai-images
 */
import { describe, expect, test } from "bun:test";
import {
  convertGenerationRequest,
  type GenerationRequest,
  type GenerationTask,
  readError,
  readGenerationRequest,
  readGenerationTask,
  type Unmapped,
  writeError,
  writeGenerationRequest,
  writeGenerationTask,
} from "racku/ai";
import { RackError } from "../src/errors.ts";
import * as F from "./fixtures/ai/generation/openai-images.ts";

const API = "openai.images";

function codeOf(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    if (error instanceof RackError) return error.code;
    throw error;
  }
  return "none";
}

// @doc docs/reference/ai.md#openai-images
// @doc docs/reference/ai.md#generation
// @doc docs/reference/ai.md#generation-normalizations
describe("round trips through OpenAI's Images API", () => {
  test("a generation comes back as it was", () => {
    for (const fixture of [F.generation, F.fullGeneration]) {
      const form = readGenerationRequest(API, fixture);
      expect(writeGenerationRequest(API, form)).toEqual(structuredClone(fixture));
    }
  });

  test("the common fields of a generation read as the mapping says", () => {
    const form = readGenerationRequest(API, F.fullGeneration);
    expect(form).toEqual({
      output: "image",
      model: "gpt-image-2.6-sunburst",
      prompt: "A lighthouse on a cliff at dusk",
      count: 2,
      width: 1536,
      height: 1024,
      quality: "high",
      format: "image/webp",
      background: "opaque",
      userId: "user-42",
      extensions: { [API]: { output_compression: 80, moderation: "low", complexity: "high" } },
    });
  });

  test("an edit as JSON comes back as it was, with its references and its mask", () => {
    const form = readGenerationRequest(API, F.jsonEdit);
    expect(form.inputs).toEqual([
      {
        type: "image",
        role: "reference",
        media: { type: "url", url: "https://example.com/otter.png" },
      },
      {
        type: "image",
        role: "reference",
        media: { type: "file", id: "file-abc123", vendor: "openai" },
      },
      {
        type: "image",
        role: "mask",
        maskMode: "alpha",
        media: { type: "data", data: Uint8Array.fromBase64(F.PNG), mediaType: "image/png" },
      },
    ]);
    expect(writeGenerationRequest(API, form)).toEqual(structuredClone(F.jsonEdit));
  });

  test("a multipart edit is written as a JSON edit, with its files as data URLs", () => {
    const form = readGenerationRequest(API, F.multipartEdit);
    expect(form.count).toBe(2);
    expect(writeGenerationRequest(API, form)).toEqual({
      method: "POST",
      prefix: "/v1",
      path: "/images/edits",
      body: {
        model: "gpt-image-2.6-sunburst",
        prompt: "Put the otter in a teacup",
        n: 2,
        svg: { model: "gpt-svg-1" },
        images: [
          { image_url: `data:image/png;base64,${F.PNG}` },
          { image_url: `data:image/jpeg;base64,${F.JPEG}` },
        ],
        mask: { image_url: `data:image/png;base64,${F.PNG}` },
      },
    });
  });

  test("answers come back as they were, with output_format from their images", () => {
    expect(writeGenerationTask(API, readGenerationTask(API, F.fullAnswer))).toEqual(
      structuredClone(F.fullAnswer),
    );
    // The specification's example has no output_format, which the writer gives from the bytes.
    const normalized = structuredClone(F.answer);
    (normalized.body as Record<string, unknown>).output_format = "png";
    expect(writeGenerationTask(API, readGenerationTask(API, F.answer))).toEqual(normalized);
  });

  test("an answer reads as a task that succeeded, its images with their type and size", () => {
    const task = readGenerationTask(API, F.fullAnswer);
    expect(task.status).toBe("succeeded");
    expect(task.createdAt).toBe(1789000000);
    expect(task.outputs?.[0]).toEqual({
      type: "image",
      media: { type: "data", data: Uint8Array.fromBase64(F.PNG), mediaType: "image/png" },
      width: 1536,
      height: 1024,
    });
    expect(task.usage).toMatchObject({ inputTokens: 60, outputTokens: 4000, totalTokens: 4060 });
  });

  test("an answer without output_format takes the type its bytes show", () => {
    const task = readGenerationTask(API, F.answer);
    const output = task.outputs?.[0] as { media: { mediaType: string } };
    expect(output.media.mediaType).toBe("image/png");
  });

  // OpenAI's reference of the Images API: user is replaced by safety_identifier, and used when
  // safety_identifier is absent.
  // @decision .agents/decisions/261205_223626-ai-mappings-after-the-vendor-check.md#openai-images
  test("user reads as userId where safety_identifier is absent, as OpenAI uses it then", () => {
    const legacy = readGenerationRequest(API, F.legacyUser);
    expect(legacy).toEqual({
      output: "image",
      model: "gpt-image-2.6-flare",
      prompt: "A cute baby sea otter",
      userId: "user-7",
    });
    // Normalization: it's written as safety_identifier.
    expect(writeGenerationRequest(API, legacy).body).toEqual({
      model: "gpt-image-2.6-flare",
      prompt: "A cute baby sea otter",
      safety_identifier: "user-7",
    });
    // Beside safety_identifier, user stays in the extensions, and both go back as they came.
    const both = readGenerationRequest(API, F.bothUsers);
    expect(both.userId).toBe("user-42");
    expect(both.extensions).toEqual({ [API]: { user: "user-7" } });
    expect(writeGenerationRequest(API, both)).toEqual(structuredClone(F.bothUsers));
    // Converted, it's the form's userId, which Gemini has no field for.
    const seen: Unmapped[] = [];
    const written = convertGenerationRequest(API, "google.images", F.legacyUser, {
      fallback: (item) => {
        seen.push(item);
        return undefined;
      },
    });
    expect(seen.map(({ kind, path, otherwise }) => [kind, path, otherwise])).toEqual([
      ["field", "userId", "drop"],
    ]);
    expect(written.body).toEqual({ contents: [{ parts: [{ text: "A cute baby sea otter" }] }] });
  });
});

describe("what OpenAI's Images API has no equivalent for", () => {
  const base: GenerationRequest = { output: "image", model: "gpt-image-2.6-flare", prompt: "p" };

  // @doc docs/reference/ai.md#generation-what-fails-without-a-fallback
  test("dimensions it has no field for fail, and settings drop, through the fallback", () => {
    const seen: Unmapped[] = [];
    const fallback = (item: Unmapped) => {
      seen.push(item);
      return undefined;
    };
    expect(
      codeOf(() =>
        writeGenerationRequest(API, { ...base, aspectRatio: "16:9", seed: 7 }, { fallback }),
      ),
    ).toBe("AI_UNMAPPED");
    expect(seen.map(({ path, otherwise }) => [path, otherwise])).toEqual([
      ["aspectRatio", "fail"],
      ["seed", "drop"],
    ]);
    const written = writeGenerationRequest(API, { ...base, seed: 7 }, { fallback });
    expect(written.body).toEqual({ model: "gpt-image-2.6-flare", prompt: "p" });
  });

  test("a fallback turns an aspect ratio into OpenAI's size", () => {
    const written = writeGenerationRequest(
      API,
      { ...base, aspectRatio: "3:2" },
      {
        fallback: (item) =>
          item.path === "aspectRatio" ? { raw: { size: "1536x1024" } } : undefined,
      },
    );
    expect(written.body).toEqual({ model: "gpt-image-2.6-flare", prompt: "p", size: "1536x1024" });
  });

  test("count 1, an opaque background, and no watermark need no field", () => {
    const written = writeGenerationRequest(API, {
      ...base,
      count: 1,
      watermark: false,
      background: "opaque",
    });
    expect(written.body).toEqual({
      model: "gpt-image-2.6-flare",
      prompt: "p",
      n: 1,
      background: "opaque",
    });
    expect(codeOf(() => writeGenerationRequest(API, { ...base, watermark: true }))).toBe(
      "AI_UNMAPPED",
    );
  });

  test("a video, a mask of white, another vendor's file, and a frame fail", () => {
    const png = {
      type: "data" as const,
      data: Uint8Array.fromBase64(F.PNG),
      mediaType: "image/png",
    };
    for (const request of [
      { ...base, output: "video" },
      {
        ...base,
        inputs: [{ type: "image" as const, role: "mask", media: png, maskMode: "white" as const }],
      },
      {
        ...base,
        inputs: [
          {
            type: "image" as const,
            role: "reference",
            media: { type: "file" as const, id: "f", vendor: "google" },
          },
        ],
      },
      { ...base, inputs: [{ type: "image" as const, role: "first_frame", media: png }] },
    ]) {
      expect(codeOf(() => writeGenerationRequest(API, request))).toBe("AI_UNMAPPED");
    }
  });

  // OpenAI's reference of POST /images/edits requires images, which a mask and a markup apply to.
  // @doc docs/reference/ai.md#openai-images
  // @decision .agents/decisions/261205_223626-ai-mappings-after-the-vendor-check.md#openai-images
  test("an edit of only a mask or a markup fails as required at images, which OpenAI's edits require", () => {
    const mask = {
      type: "image" as const,
      role: "mask",
      maskMode: "alpha" as const,
      media: { type: "file" as const, id: "file-mask", vendor: "openai" },
    };
    const markup = { type: "vendor" as const, api: API, value: { markup: { strokes: [] } } };
    for (const inputs of [[mask], [markup], [mask, markup]]) {
      const seen: Unmapped[] = [];
      const fallback = (item: Unmapped) => {
        seen.push(item);
        return undefined;
      };
      expect(codeOf(() => writeGenerationRequest(API, { ...base, inputs }, { fallback }))).toBe(
        "AI_UNMAPPED",
      );
      expect(seen.map(({ kind, path, otherwise }) => [kind, path, otherwise])).toEqual([
        ["required", "images", "fail"],
      ]);
    }
    // OpenAI's own edit of a mask alone reads, and fails when it's written.
    const read = readGenerationRequest(API, F.maskOnlyEdit);
    expect(read.inputs).toEqual([mask]);
    expect(codeOf(() => writeGenerationRequest(API, read))).toBe("AI_UNMAPPED");
    // A fallback may give the images.
    const given = writeGenerationRequest(
      API,
      { ...base, inputs: [mask] },
      {
        fallback: (item) =>
          item.path === "images" ? { raw: { images: [{ file_id: "file-image" }] } } : undefined,
      },
    );
    expect(given).toEqual({
      method: "POST",
      prefix: "/v1",
      path: "/images/edits",
      body: {
        model: "gpt-image-2.6-flare",
        prompt: "p",
        mask: { file_id: "file-mask" },
        images: [{ file_id: "file-image" }],
      },
    });
  });

  test("a request without a model fails as a required item, and width without height doesn't fit", () => {
    expect(codeOf(() => writeGenerationRequest(API, { output: "image", prompt: "p" }))).toBe(
      "AI_UNMAPPED",
    );
    expect(codeOf(() => writeGenerationRequest(API, { ...base, width: 512 }))).toBe("AI_INVALID");
  });

  test("a task that hasn't ended, or failed, can't be an answer of an API that answers at once", () => {
    expect(codeOf(() => writeGenerationTask(API, { status: "queued" }))).toBe("AI_UNMAPPED");
    expect(
      codeOf(() => writeGenerationTask(API, { status: "failed", error: { message: "no" } })),
    ).toBe("AI_UNMAPPED");
  });

  test("text outputs drop, and a video output fails", () => {
    const task: GenerationTask = {
      status: "succeeded",
      createdAt: 1,
      outputs: [
        { type: "text", text: "Here you go" },
        { type: "image", media: { type: "url", url: "https://example.com/a.png" } },
      ],
    };
    expect(writeGenerationTask(API, task).body).toEqual({
      created: 1,
      data: [{ url: "https://example.com/a.png" }],
    });
    expect(
      codeOf(() =>
        writeGenerationTask(API, {
          status: "succeeded",
          outputs: [{ type: "video", media: { type: "url", url: "https://example.com/a.mp4" } }],
        }),
      ),
    ).toBe("AI_UNMAPPED");
  });
});

describe("answers that are errors", () => {
  // @doc docs/reference/ai.md#errors-of-the-generation-apis
  test("an answer of 400 or above isn't a task, and readError reads it", () => {
    expect(codeOf(() => readGenerationTask(API, F.moderationError))).toBe("AI_INVALID");
    const error = readError(API, F.moderationError.body, 400);
    expect(error).toMatchObject({
      type: "content_filter",
      code: "moderation_blocked",
      status: 400,
    });
    expect(writeError(API, error)).toEqual({ status: 400, body: F.moderationError.body });
  });

  test("content_filter is OpenAI's moderation block", () => {
    expect(writeError(API, { message: "blocked", type: "content_filter" })).toEqual({
      status: 400,
      body: {
        error: {
          message: "blocked",
          type: "image_generation_user_error",
          param: null,
          code: "moderation_blocked",
        },
      },
    });
  });
});

test("an output_format named after a property of Object.prototype stays in the extensions", () => {
  const form = readGenerationRequest(API, {
    method: "POST",
    path: "/images/generations",
    body: { model: "m", prompt: "p", output_format: "constructor" },
  });
  expect(form.format).toBeUndefined();
  expect(form.extensions?.[API]).toEqual({ output_format: "constructor" });
  expect(
    codeOf(() =>
      writeGenerationRequest(API, { output: "image", model: "m", format: "constructor" }),
    ),
  ).toBe("AI_UNMAPPED");
});
